import { createClient } from '@libsql/client';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { Prisma, PrismaClient } from '@prisma/client';
import { NotFoundException } from '@nestjs/common';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaService } from '../prisma/prisma.service';
import {
  RunLifecycleService,
  RUN_HEARTBEAT_MS,
  RUN_LEASE_MS,
} from './run-lifecycle.service';

const migrationDir = join(__dirname, '../../prisma/migrations');
const leaseMigration = '20261127040000';
const migrations = readdirSync(migrationDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map(({ name }) => name)
  .sort();

async function applyMigrations(url: string, beforeLease?: () => Promise<void>) {
  const db = createClient({ url });
  try {
    for (const name of migrations.filter((n) => n < leaseMigration)) {
      await db.executeMultiple(
        readFileSync(join(migrationDir, name, 'migration.sql'), 'utf8'),
      );
    }
    await beforeLease?.();
    for (const name of migrations.filter((n) => n >= leaseMigration)) {
      await db.executeMultiple(
        readFileSync(join(migrationDir, name, 'migration.sql'), 'utf8'),
      );
    }
  } finally {
    db.close();
  }
}

function freshUrl(dir: string, name: string) {
  return `file:${join(dir, name)}`;
}

async function waitForAbort(signal: AbortSignal, timeout: number) {
  if (signal.aborted) return;
  const timer = new AbortController();
  let onAbort: () => void;
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
      }),
      delay(timeout, undefined, { signal: timer.signal }).then(() => {
        throw new Error('运行没有在期望时限内发出取消信号');
      }),
    ]);
  } finally {
    timer.abort();
    signal.removeEventListener('abort', onAbort!);
  }
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'llm-lifecycle-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

it('迁移只中断仍在执行的旧行，保留原回答与时间', async () => {
  const url = freshUrl(dir, 'legacy.db');
  const raw = createClient({ url });
  try {
    await applyMigrations(url, async () => {
      await raw.executeMultiple(`
        INSERT INTO "Task" (id, title, prompt, "updatedAt") VALUES ('task', '旧题', '题面', CURRENT_TIMESTAMP);
        INSERT INTO "TaskRun" (id, "taskId", "modelId", status, output, "completedAt") VALUES
          ('running', 'task', 'M', 'running', '旧片段', NULL),
          ('pending', 'task', 'M', 'pending', NULL, NULL),
          ('completed', 'task', 'M', 'completed', '旧回答', '2026-01-01 00:00:00');
      `);
    });
    const result = await raw.execute(
      'SELECT id, status, output, "completedAt" FROM "TaskRun" ORDER BY id',
    );
    expect(result.rows).toEqual([
      {
        id: 'completed',
        status: 'completed',
        output: '旧回答',
        completedAt: '2026-01-01 00:00:00',
      },
      { id: 'pending', status: 'interrupted', output: null, completedAt: null },
      {
        id: 'running',
        status: 'interrupted',
        output: '旧片段',
        completedAt: null,
      },
    ]);
  } finally {
    raw.close();
  }
});

describe('运行租约', () => {
  let db: PrismaClient;
  let peerDb: PrismaClient;
  let owner: RunLifecycleService;
  let peer: RunLifecycleService;
  let taskId: string;

  beforeAll(async () => {
    const url = freshUrl(dir, 'runs.db');
    await applyMigrations(url);
    const journal = createClient({ url });
    try {
      await journal.execute('PRAGMA journal_mode=WAL');
    } finally {
      journal.close();
    }
    db = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
    peerDb = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
    taskId = (await db.task.create({ data: { title: '测试', prompt: '题面' } }))
      .id;
  });

  beforeEach(() => {
    owner = new RunLifecycleService(db as PrismaService);
    peer = new RunLifecycleService(peerDb as PrismaService);
  });

  afterEach(() => {
    owner?.onModuleDestroy();
    peer?.onModuleDestroy();
  });
  afterAll(async () => {
    await Promise.all([db?.$disconnect(), peerDb?.$disconnect()]);
  });

  const get = (id: string) => db.taskRun.findUniqueOrThrow({ where: { id } });
  const make = (
    lifecycle: RunLifecycleService,
    fields: Partial<Prisma.TaskRunUncheckedCreateInput> = {},
  ) =>
    db.taskRun.create({
      data: {
        taskId,
        modelId: 'M',
        status: 'running',
        ...lifecycle.claimFields(),
        ...fields,
      },
    });

  it('同实例的取消立即发出信号，迟到的成功只能保留已有的部分结果', async () => {
    const run = await make(owner, { thinkingOutput: '已有思路' });
    const signal = await owner.track(run.id);
    await expect(owner.cancel(run.id)).resolves.toEqual({
      id: run.id,
      status: 'cancelling',
    });
    expect(signal.aborted).toBe(true);
    await expect(owner.cancel(run.id)).resolves.toEqual({
      id: run.id,
      status: 'cancelling',
    });
    await expect(
      owner.finish(run.id, {
        status: 'completed',
        output: '已有片段',
        thinkingOutput: null,
        completedAt: new Date(),
        latencyMs: 100,
      }),
    ).resolves.toMatchObject({ status: 'cancelled' });
    await expect(owner.cancel(run.id)).resolves.toEqual({
      id: run.id,
      status: 'cancelled',
    });
    expect(await get(run.id)).toMatchObject({
      status: 'cancelled',
      output: '已有片段',
      thinkingOutput: '已有思路',
      completedAt: expect.any(Date),
      latencyMs: null,
    });
  });

  it('先入库的完成终态不会被取消覆盖，不存在的运行返回 404', async () => {
    const run = await make(owner);
    const completedAt = new Date();
    await expect(
      owner.finish(run.id, {
        status: 'completed',
        output: '完整',
        completedAt,
      }),
    ).resolves.toMatchObject({ status: 'completed' });
    await expect(peer.cancel(run.id)).resolves.toEqual({
      id: run.id,
      status: 'completed',
    });
    expect(await get(run.id)).toMatchObject({
      status: 'completed',
      output: '完整',
      completedAt,
    });
    await expect(peer.cancel('不存在')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('启动只回收失去租约的有归属运行，不影响其他实例和无归属行', async () => {
    const expired = await make(owner, {
      leaseExpiresAt: new Date(0),
      output: '部分',
      status: 'cancelling',
    });
    const live = await make(owner);
    const unowned = await make(owner, {
      executionOwner: null,
      leaseExpiresAt: null,
    });
    expect(owner.claimFields().executionOwner).not.toBe(
      peer.claimFields().executionOwner,
    );
    await peer.onModuleInit();
    expect(await get(expired.id)).toMatchObject({
      status: 'interrupted',
      output: '部分',
      completedAt: null,
      latencyMs: null,
    });
    expect(await get(live.id)).toMatchObject({ status: 'running' });
    expect(await get(unowned.id)).toMatchObject({ status: 'running' });
  });

  it('只确认本实例过期运行的中断，不为其他实例或已删除的行伪造终态', async () => {
    const expired = await make(owner, {
      leaseExpiresAt: new Date(0),
      output: '部分',
    });
    const foreign = await make(peer, { leaseExpiresAt: new Date(0) });
    const deleted = await make(owner);
    await db.taskRun.delete({ where: { id: deleted.id } });
    const draft = {
      status: 'completed',
      output: '迟到',
      completedAt: new Date(),
      latencyMs: 10,
    };
    await expect(owner.finish(expired.id, draft)).resolves.toMatchObject({
      status: 'interrupted',
    });
    await expect(owner.finish(foreign.id, draft)).resolves.toBeNull();
    await expect(owner.finish(deleted.id, draft)).resolves.toBeNull();
    expect(await get(expired.id)).toMatchObject({
      status: 'interrupted',
      output: '部分',
      completedAt: null,
      latencyMs: null,
    });
    expect(await get(foreign.id)).toMatchObject({
      status: 'running',
      output: null,
    });
    expect(
      await db.taskRun.findUnique({ where: { id: deleted.id } }),
    ).toBeNull();
  });

  it('注册返回前发现另一实例早先提交的取消', async () => {
    const run = await make(owner);
    await peer.cancel(run.id);
    const signal = await owner.track(run.id);
    expect(signal.aborted).toBe(true);
  });

  it('执行检查点在下一次心跳之前也能阻止跨实例取消的运行', async () => {
    const run = await make(owner);
    const signal = await owner.track(run.id);
    const lease = (await get(run.id)).leaseExpiresAt;
    await owner.checkpoint(run.id);
    expect((await get(run.id)).leaseExpiresAt).toEqual(lease);
    await peer.cancel(run.id);
    expect(signal.aborted).toBe(false);
    await expect(owner.checkpoint(run.id)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(signal.aborted).toBe(true);
  });

  it('重复注册过期运行不会复活租约', async () => {
    const run = await make(owner, { leaseExpiresAt: new Date(0) });
    const [first, second] = await Promise.all([
      owner.track(run.id),
      owner.track(run.id),
    ]);
    expect(first).toBe(second);
    expect(first.aborted).toBe(true);
    expect(await get(run.id)).toMatchObject({ leaseExpiresAt: new Date(0) });
  });

  it('关闭服务只中止本实例，不写入虚假的完成信息', async () => {
    const run = await make(owner);
    const otherRun = await make(peer);
    const signal = await owner.track(run.id);
    const otherSignal = await peer.track(otherRun.id);
    owner.onModuleDestroy();
    expect(signal.aborted).toBe(true);
    expect(otherSignal.aborted).toBe(false);
    await expect(
      owner.finish(run.id, { status: 'completed', completedAt: new Date() }),
    ).resolves.toBeNull();
    expect(await get(run.id)).toMatchObject({
      status: 'running',
      completedAt: null,
    });
  });

  it('独立连接同时完成与取消只会产生一个终态', async () => {
    for (let index = 0; index < 20; index++) {
      const run = await make(owner);
      const cancelRun = () => peer.cancel(run.id);
      const finishRun = () =>
        owner.finish(run.id, { status: 'completed', completedAt: new Date() });
      const [finish, cancel] =
        index % 2 === 0
          ? await Promise.all([finishRun(), cancelRun()])
          : await Promise.all([cancelRun(), finishRun()]).then(
              ([cancel, finish]) => [finish, cancel] as const,
            );
      const expected =
        cancel.status === 'completed' ? 'completed' : 'cancelled';
      expect(finish).toMatchObject({ status: expected });
      expect(await get(run.id)).toMatchObject({ status: expected });
    }
  });

  it.each(['读', '写'])(
    '另一连接的%s事务释放 SQLite 锁后，取消会真实提交',
    async (kind) => {
      const run = await make(owner);
      let locked: () => void;
      const ready = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const transaction = db.$transaction(async (tx) => {
        if (kind === '读')
          await tx.$queryRaw`SELECT "title" FROM "Task" WHERE "id" = ${taskId}`;
        else
          await tx.$executeRaw`UPDATE "Task" SET "title" = "title" WHERE "id" = ${taskId}`;
        locked();
        await delay(80);
      });
      try {
        await ready;
        await expect(peer.cancel(run.id)).resolves.toEqual({
          id: run.id,
          status: 'cancelling',
        });
      } finally {
        await transaction;
      }
      expect(await get(run.id)).toMatchObject({ status: 'cancelling' });
    },
  );

  it('续租卡住时，本地租约到期仍会中止运行并阻止迟到完成', async () => {
    const run = await make(owner);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const expiry = new Date(Date.now() + RUN_LEASE_MS);
    const renew = jest
      .spyOn(db, '$transaction')
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce([{ id: run.id, leaseExpiresAt: expiry }])
      .mockImplementation(() => new Promise<never>(() => undefined));
    try {
      await owner.onModuleInit();
      const signal = await owner.track(run.id);
      await jest.advanceTimersByTimeAsync(RUN_LEASE_MS - RUN_HEARTBEAT_MS);
      expect(signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(RUN_HEARTBEAT_MS);
      expect(signal.aborted).toBe(true);
      expect(renew).toHaveBeenCalledTimes(3);
      renew.mockRestore();
      await expect(
        owner.finish(run.id, { status: 'completed' }),
      ).resolves.toBeNull();
    } finally {
      owner.onModuleDestroy();
      renew.mockRestore();
      jest.useRealTimers();
    }
    expect(await get(run.id)).toMatchObject({
      status: 'running',
      leaseExpiresAt: run.leaseExpiresAt,
    });
  });

  it('心跳只续租本地活跃运行，跨实例取消通过心跳中止', async () => {
    const active = await make(owner, {
      leaseExpiresAt: new Date(Date.now() + 8_000),
    });
    const inactive = await make(owner, {
      leaseExpiresAt: new Date(Date.now() + 8_000),
    });
    await owner.onModuleInit();
    const signal = await owner.track(active.id);
    for (
      let i = 0;
      i < 20 &&
      (await get(active.id)).leaseExpiresAt?.getTime() ===
        active.leaseExpiresAt?.getTime();
      i++
    ) {
      await delay(20);
    }
    expect((await get(active.id)).leaseExpiresAt!.getTime()).toBeGreaterThan(
      active.leaseExpiresAt!.getTime(),
    );
    expect((await get(inactive.id)).leaseExpiresAt).toEqual(
      inactive.leaseExpiresAt,
    );
    expect(signal.aborted).toBe(false);
    await peer.cancel(active.id);
    await waitForAbort(signal, RUN_HEARTBEAT_MS + 1000);
  });
});
