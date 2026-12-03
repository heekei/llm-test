import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { retrySqliteBusy } from '../prisma/retry-sqlite-busy';

export const RUN_HEARTBEAT_MS = 2_000;
export const RUN_LEASE_MS = 20_000;

const RUNNABLE = ['pending', 'running'];
const ACTIVE = [...RUNNABLE, 'cancelling'];
const INTERRUPTED = {
  status: 'interrupted',
  error: 'Run execution was interrupted',
};
const LEASE_LOST = new Error(INTERRUPTED.error);
// 租约使用 PrismaLibSql 的 UTC 时间字符串格式，以便按索引直接比较。
const LEASE_TIME_FORMAT = '%Y-%m-%dT%H:%M:%f+00:00';
const LEASE_NOW = Prisma.sql`strftime(${LEASE_TIME_FORMAT}, 'now')`;
const RELEASED = Prisma.sql`"executionOwner" = NULL, "leaseExpiresAt" = NULL`;
const PARTIAL_FIELDS = [
  'output',
  'thinkingOutput',
  'agentTrace',
  'agentStats',
  'tokensIn',
  'tokensOut',
  'firstTokenAt',
] as const;
const FINAL_FIELDS = [...PARTIAL_FIELDS, 'latencyMs', 'sandboxId'] as const;

type LocalRun = {
  controller: AbortController;
  expiresAt: number;
  confirmed: boolean;
  ready: Promise<AbortSignal>;
};
type Outcome = { status: string; error?: string | null };

function setValue<T>(value: T | { set?: T }): T {
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    if ('set' in value) return value.set as T;
    throw new Error('Run results must assign field values');
  }
  return value as T;
}

function sqliteValue(value: string | number | Date | null) {
  return value instanceof Date
    ? value.toISOString().replace('Z', '+00:00')
    : value;
}

async function untilAborted<T>(
  signal: AbortSignal,
  query: () => PromiseLike<T>,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let onAbort: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([query(), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
}

@Injectable()
export class RunLifecycleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RunLifecycleService.name);
  private readonly executionOwner = randomUUID();
  private readonly runs = new Map<string, LocalRun>();
  private timer?: NodeJS.Timeout;
  private polling = false;
  private closed = false;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => void this.heartbeat(), RUN_HEARTBEAT_MS);
    this.timer.unref();
    await this.heartbeat();
  }

  onModuleDestroy(): void {
    this.closed = true;
    clearInterval(this.timer);
    for (const { controller } of this.runs.values()) controller.abort();
    this.runs.clear();
  }

  claimFields(): { executionOwner: string; leaseExpiresAt: Date } {
    return {
      executionOwner: this.executionOwner,
      leaseExpiresAt: new Date(Date.now() + RUN_LEASE_MS),
    };
  }

  track(id: string): Promise<AbortSignal> {
    if (this.closed) return Promise.resolve(AbortSignal.abort());
    const tracked = this.runs.get(id);
    if (tracked) return tracked.ready;
    const controller = new AbortController();
    const run: LocalRun = {
      controller,
      expiresAt: Date.now() + RUN_LEASE_MS,
      confirmed: false,
      ready: this.confirmLease(id, controller.signal).then((expiresAt) => {
        if (expiresAt === undefined || this.runs.get(id) !== run) {
          controller.abort();
        } else if (expiresAt <= Date.now()) {
          controller.abort(LEASE_LOST);
        } else {
          run.expiresAt = expiresAt;
          run.confirmed = true;
        }
        return controller.signal;
      }),
    };
    this.runs.set(id, run);
    return run.ready;
  }

  release(id: string): void {
    this.runs.delete(id);
  }

  async checkpoint(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run || this.closed) throw LEASE_LOST;
    const signal = await run.ready;
    signal.throwIfAborted();
    try {
      const rows = await untilAborted(signal, () =>
        retrySqliteBusy(() => {
          signal.throwIfAborted();
          if (this.closed || this.runs.get(id) !== run) throw LEASE_LOST;
          return this.prisma.$queryRaw<{ status: string }[]>`
          SELECT "status" FROM "TaskRun"
          WHERE "id" = ${id} AND "executionOwner" = ${this.executionOwner}
            AND "status" IN (${Prisma.join(ACTIVE)}) AND "leaseExpiresAt" > ${LEASE_NOW}
        `;
        }),
      );
      if (!rows?.[0] || this.runs.get(id) !== run)
        run.controller.abort(LEASE_LOST);
      else if (rows[0].status === 'cancelling') run.controller.abort();
      signal.throwIfAborted();
    } catch (error) {
      run.controller.abort(error);
      throw error;
    }
  }

  async cancel(id: string): Promise<{ id: string; status: string }> {
    const [changed] = await this.writeRows<{
      id: string;
      status: string;
    }>(Prisma.sql`
      UPDATE "TaskRun" SET "status" = 'cancelling'
      WHERE "id" = ${id} AND "status" IN (${Prisma.join(RUNNABLE)})
      RETURNING "id", "status"
    `);
    const run =
      changed ??
      (await retrySqliteBusy(() => {
        if (this.closed)
          throw new ServiceUnavailableException(
            'Run lifecycle is shutting down',
          );
        return this.prisma.taskRun.findUnique({
          where: { id },
          select: { id: true, status: true },
        });
      }));
    if (!run) throw new NotFoundException(`Run ${id} not found`);
    if (run.status === 'cancelling') this.runs.get(id)?.controller.abort();
    return run;
  }

  async finish(
    id: string,
    data: Prisma.TaskRunUpdateManyMutationInput,
  ): Promise<Outcome | null> {
    if (this.closed) return null;
    if (this.runs.get(id)?.controller.signal.reason !== LEASE_LOST) {
      const finished = await this.finalizeActiveRun(id, data);
      if (finished) return finished;
    }
    if (this.closed) return null;
    const [interrupted] = await this.writeRows<Outcome>(Prisma.sql`
      ${this.interruptExpired(Prisma.sql`AND "id" = ${id} AND "executionOwner" = ${this.executionOwner}`)}
      RETURNING "status", "error"
    `);
    if (interrupted) return interrupted;
    const run = await retrySqliteBusy(async () => {
      if (this.closed) return null;
      return this.prisma.taskRun.findUnique({
        where: { id },
        select: { status: true, error: true },
      });
    });
    return !this.closed && run && !ACTIVE.includes(run.status) ? run : null;
  }

  private async finalizeActiveRun(
    id: string,
    data: Prisma.TaskRunUpdateManyMutationInput,
  ): Promise<Outcome | undefined> {
    const status = setValue(data.status);
    if (status !== 'completed' && status !== 'error') {
      throw new Error('Run results must declare a completed or error status');
    }
    const updates = FINAL_FIELDS.flatMap((field) => {
      const value = setValue<string | number | Date | null | undefined>(
        data[field],
      );
      if (value === undefined) return [];
      const column = Prisma.raw(`"${field}"`);
      const parameter = sqliteValue(value);
      if (
        value !== null &&
        PARTIAL_FIELDS.some((partial) => partial === field)
      ) {
        return [Prisma.sql`${column} = ${parameter}`];
      }
      return [
        Prisma.sql`${column} = CASE WHEN "status" = 'running' THEN ${parameter} ELSE ${column} END`,
      ];
    });
    const error = setValue(data.error);
    const finalError =
      error === undefined ? Prisma.sql`"error"` : Prisma.sql`${error}`;
    const endedAt = setValue(data.completedAt);
    const finalTime =
      endedAt === undefined
        ? Prisma.sql`"completedAt"`
        : Prisma.sql`${sqliteValue(endedAt)}`;
    const [finished] = await this.writeRows<Outcome>(
      Prisma.sql`
      UPDATE "TaskRun" SET ${Prisma.join([
        ...updates,
        Prisma.sql`"status" = CASE WHEN "status" = 'cancelling' THEN 'cancelled' ELSE ${status} END`,
        Prisma.sql`"error" = CASE WHEN "status" = 'cancelling' THEN NULL ELSE ${finalError} END`,
        Prisma.sql`"completedAt" = CASE WHEN "status" = 'cancelling' THEN ${LEASE_NOW} ELSE ${finalTime} END`,
        RELEASED,
      ])}
      WHERE "id" = ${id} AND "executionOwner" = ${this.executionOwner}
        AND "status" IN ('running', 'cancelling') AND "leaseExpiresAt" > ${LEASE_NOW}
      RETURNING "status", "error"
    `,
      () => this.runs.get(id)?.controller.signal.reason === LEASE_LOST,
    );
    return finished;
  }

  private async confirmLease(
    id: string,
    signal: AbortSignal,
  ): Promise<number | undefined> {
    try {
      const rows = await untilAborted(signal, () =>
        this.renew(() => (signal.aborted ? [] : [id])),
      );
      return rows?.[0]?.leaseExpiresAt.getTime();
    } catch {
      this.logger.warn('Unable to confirm a run lease before execution');
    }
  }

  private async writeRows<T>(
    query: Prisma.Sql,
    skip?: () => boolean,
  ): Promise<T[]> {
    return (await this.write((tx) => tx.$queryRaw<T[]>(query), skip)) ?? [];
  }

  private write<T>(
    operation: (tx: Prisma.TransactionClient) => PromiseLike<T>,
    skip = () => false,
  ): Promise<T | undefined> {
    const inactive = () => this.closed || skip();
    // 隔离失败的写入连接；libSQL 的隐式写入遇到 SQLITE_BUSY 后可能返回未提交的结果。
    return retrySqliteBusy(async () => {
      if (inactive()) return undefined;
      return this.prisma.$transaction(async (tx) =>
        inactive() ? undefined : operation(tx),
      );
    });
  }

  private async renew(candidates: () => string[]) {
    return (
      (await this.write(async (tx) => {
        const ids = candidates();
        if (!ids.length) return [];
        return tx.$queryRaw<{ id: string; leaseExpiresAt: Date }[]>`
        UPDATE "TaskRun"
        SET "leaseExpiresAt" = strftime(${LEASE_TIME_FORMAT}, 'now', ${`+${RUN_LEASE_MS / 1000} seconds`})
        WHERE "id" IN (${Prisma.join(ids)}) AND "executionOwner" = ${this.executionOwner}
          AND "status" IN (${Prisma.join(RUNNABLE)}) AND "leaseExpiresAt" > ${LEASE_NOW}
        RETURNING "id", "leaseExpiresAt"
      `;
      })) ?? []
    );
  }

  private interruptExpired(scope = Prisma.empty): Prisma.Sql {
    return Prisma.sql`
      UPDATE "TaskRun" SET "status" = ${INTERRUPTED.status}, "error" = ${INTERRUPTED.error}, ${RELEASED}
      WHERE "executionOwner" IS NOT NULL AND "status" IN (${Prisma.join(ACTIVE)})
        AND "leaseExpiresAt" <= ${LEASE_NOW} ${scope}
    `;
  }

  private async heartbeat(): Promise<void> {
    if (this.closed) return;
    const now = Date.now();
    for (const run of this.runs.values()) {
      if (run.expiresAt <= now) run.controller.abort(LEASE_LOST);
    }
    if (this.polling) return;
    const active = [...this.runs].filter(
      ([, run]) => run.confirmed && !run.controller.signal.aborted,
    );
    this.polling = true;
    try {
      if (active.length) {
        const renewed = await this.renew(() =>
          active.flatMap(([id, run]) =>
            this.runs.get(id) === run && !run.controller.signal.aborted
              ? [id]
              : [],
          ),
        );
        const leases = new Map(
          renewed.map(({ id, leaseExpiresAt }) => [
            id,
            leaseExpiresAt.getTime(),
          ]),
        );
        for (const [id, run] of active) {
          if (this.runs.get(id) !== run) continue;
          const expiresAt = leases.get(id);
          if (expiresAt === undefined) run.controller.abort();
          else if (expiresAt <= Date.now()) run.controller.abort(LEASE_LOST);
          else run.expiresAt = expiresAt;
        }
      }
      if (!this.closed)
        await this.write((tx) => tx.$executeRaw(this.interruptExpired()));
    } catch {
      this.logger.warn('Unable to maintain run leases');
    } finally {
      this.polling = false;
    }
  }
}
