import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  from,
  fromEvent,
  lastValueFrom,
  Observable,
  Subject,
  takeUntil,
  tap,
} from 'rxjs';
import { Prisma } from '@prisma/client';
import { RunLifecycleService } from '../common/run-lifecycle.service';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { retrySqliteBusy } from '../prisma/retry-sqlite-busy';
import { EncryptionService } from '../common/encryption.service';
import { parseCriteria } from '../common/parse-json-array';
import { serializeRunInputSnapshot } from '../common/run-input-snapshot';
import { parseRunData } from '../common/run-view';
import { runDurationMs } from '../common/run-duration';
import type { StreamChatParams } from '../llm/adapters/adapter.interface';
import { streamSimpleReasoning } from '../llm/adapters/simple-reasoning';
import { AdapterFactory } from '../llm/factories/adapter.factory';
import { CreateTaskDto, UpdateTaskDto } from './dto/task.dto';
import {
  isValidRunTargetBatch,
  RUN_TARGET_BATCH_ERROR,
  RunTargetDto,
} from './dto/run-task.dto';
import { AgentService } from '../agent/agent.service';

interface SseEvent {
  data: string;
}

@Injectable()
export class TasksService {
  constructor(
    private prisma: PrismaService,
    private encryption: EncryptionService,
    private adapterFactory: AdapterFactory,
    private agentService: AgentService,
    private readonly lifecycle: RunLifecycleService,
  ) {}

  async findAll() {
    const tasks = await this.prisma.task.findMany({
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { runs: true } } },
    });
    return tasks.map((t) => this.parseDefaultTargets(t));
  }

  async findOne(id: string) {
    const task = await this.prisma.task.findUnique({
      where: { id },
      include: {
        runs: {
          orderBy: { createdAt: 'desc' },
          include: { provider: { select: { id: true, name: true } } },
        },
      },
    });
    if (!task) throw new NotFoundException(`Task ${id} not found`);
    return this.parseDefaultTargets(task);
  }

  async create(dto: CreateTaskDto) {
    const { requestId, ...taskData } = dto;
    const data: any = taskData;
    if (requestId !== undefined) data.id = requestId;
    if (dto.criteria !== undefined)
      data.criteria = JSON.stringify(dto.criteria);
    if (dto.defaultTargets && dto.defaultTargets.length > 0) {
      data.defaultTargets = JSON.stringify(dto.defaultTargets);
    } else {
      delete data.defaultTargets;
    }
    // JSON-stringify tools array if present
    if (data.tools !== undefined) {
      data.tools = data.tools ? JSON.stringify(data.tools) : null;
    }
    // JSON-stringify attachmentFiles array if present
    if (dto.attachmentFiles && dto.attachmentFiles.length > 0) {
      data.attachmentFiles = JSON.stringify(dto.attachmentFiles);
    } else {
      delete data.attachmentFiles;
    }
    try {
      const task = await this.prisma.task.create({ data });
      return { ...task, criteria: parseCriteria(task.criteria) };
    } catch (error) {
      if (
        requestId !== undefined &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const driver = error.meta?.driverAdapterError as
          | { cause?: { constraint?: { fields?: string[] } } }
          | undefined;
        const fields = driver?.cause?.constraint?.fields;
        if (fields?.length === 1 && fields[0] === 'id') {
          throw new ConflictException('该 requestId 已用于创建任务');
        }
      }
      throw error;
    }
  }

  private parseDefaultTargets(task: any): any {
    const result = { ...task, criteria: parseCriteria(task.criteria) };
    if (task.defaultTargets && typeof task.defaultTargets === 'string') {
      try {
        result.defaultTargets = JSON.parse(task.defaultTargets);
      } catch {
        result.defaultTargets = null;
      }
    }
    if (task.attachmentFiles && typeof task.attachmentFiles === 'string') {
      try {
        result.attachmentFiles = JSON.parse(task.attachmentFiles);
      } catch {
        result.attachmentFiles = null;
      }
    }
    if (task.runs) {
      result.runs = task.runs.map(parseRunData);
    }
    return result;
  }

  async update(id: string, dto: UpdateTaskDto) {
    await this.findOne(id);
    const data: any = { ...dto };
    if (dto.criteria !== undefined)
      data.criteria = JSON.stringify(dto.criteria);
    // JSON-stringify tools array if present (SQLite text field)
    if (dto.tools !== undefined) {
      data.tools = dto.tools ? JSON.stringify(dto.tools) : null;
    }
    if (dto.attachmentFiles !== undefined) {
      data.attachmentFiles = dto.attachmentFiles?.length
        ? JSON.stringify(dto.attachmentFiles)
        : null;
    }
    const task = await this.prisma.task.update({ where: { id }, data });
    return { ...task, criteria: parseCriteria(task.criteria) };
  }

  async remove(id: string) {
    await this.findOne(id);
    await this.prisma.task.delete({ where: { id } });
  }

  runTaskStream(taskId: string, targets: RunTargetDto[]): Observable<SseEvent> {
    const out = new Subject<SseEvent>();

    void (async () => {
      try {
        const task = await retrySqliteBusy(() =>
          this.prisma.task.findUnique({ where: { id: taskId } }),
        );
        if (!task) {
          out.next({
            data: JSON.stringify({
              type: 'error',
              error: `Task ${taskId} not found`,
            }),
          });
          out.complete();
          return;
        }

        if (!isValidRunTargetBatch(targets)) {
          throw new Error(RUN_TARGET_BATCH_ERROR);
        }
        const inputSnapshot = await serializeRunInputSnapshot(task);
        const rows = targets.map(({ providerId, modelId, reasoningEffort }) => ({
          id: randomUUID(),
          taskId,
          providerId,
          modelId,
          ...this.lifecycle.claimFields(),
          inputSnapshot:
            task.mode === 'simple' && reasoningEffort !== undefined
              ? JSON.stringify({
                  ...JSON.parse(inputSnapshot),
                  targetReasoningEffort: reasoningEffort,
                })
              : inputSnapshot,
          status: 'running',
          startedAt: new Date(),
        }));
        const runs = await retrySqliteBusy(() =>
          this.prisma.$transaction(
            rows.map((data) => this.prisma.taskRun.create({ data })),
          ),
        );

        // Emit created events
        for (let i = 0; i < runs.length; i++) {
          out.next({
            data: JSON.stringify({
              type: 'created',
              runId: runs[i].id,
              providerId: targets[i].providerId,
              modelId: targets[i].modelId,
            }),
          });
        }

        await Promise.all(
          runs.map(async (run, i) => {
            try {
              const signal = await this.lifecycle.track(run.id);
              await this.executeRun(task, run, targets[i], out, signal);
            } catch {
              out.next({
                data: JSON.stringify({
                  type: 'status_unconfirmed',
                  runId: run.id,
                  error: '无法确认运行终态，请查看最新运行状态',
                }),
              });
            } finally {
              this.lifecycle.release(run.id);
            }
          }),
        );
        out.next({ data: JSON.stringify({ type: 'done' }) });
        out.complete();
      } catch (err: any) {
        out.next({
          data: JSON.stringify({ type: 'error', error: err.message }),
        });
        out.complete();
      }
    })();

    return out.asObservable();
  }

  private async executeRun(
    task: any,
    run: any,
    target: RunTargetDto,
    out: Subject<SseEvent>,
    signal: AbortSignal,
  ) {
    const startTime = Date.now();
    let firstTokenTime: number | null = null;
    let accumulated = '';
    let accumulatedThinking = '';
    let failure: string | undefined;
    const finish = (data: Prisma.TaskRunUpdateManyMutationInput) =>
      this.lifecycle.finish(run.id, data);

    try {
      signal.throwIfAborted();
      const provider = await retrySqliteBusy(() =>
        this.prisma.provider.findUnique({ where: { id: target.providerId } }),
      );
      if (!provider) throw new Error(`Provider ${target.providerId} not found`);

      signal.throwIfAborted();
      const apiKey = this.encryption.decrypt(provider.apiKey);
      if (task.mode === 'agentic') {
        return this.agentService.runAgent(
          task,
          run,
          target,
          provider,
          apiKey,
          out,
          signal,
          finish,
          () => this.lifecycle.checkpoint(run.id),
        );
      }

      await this.lifecycle.checkpoint(run.id);
      signal.throwIfAborted();
      const params: StreamChatParams = {
        apiBaseUrl: provider.apiBaseUrl,
        apiKey,
        modelId: target.modelId,
        systemPrompt: task.systemPrompt ?? undefined,
        userPrompt: task.prompt,
        temperature: task.temperature,
        maxTokens: task.maxTokens,
        thinkingBudgetTokens: task.thinkingBudgetTokens ?? undefined,
        reasoningEffort: task.reasoningEffort ?? undefined,
        signal,
      };
      const stream =
        task.mode === 'simple' && target.reasoningEffort !== undefined
          ? from(streamSimpleReasoning(provider.adapterType, params, target.reasoningEffort))
          : this.adapterFactory.get(provider.adapterType).streamChat(params);
      await lastValueFrom(
        stream.pipe(
          takeUntil(fromEvent(signal, 'abort')),
          tap((raw) => {
            let type = 'delta';
            let content = raw;
            try {
              const delta = JSON.parse(raw);
              if (typeof delta?.content === 'string') {
                content = delta.content;
                if (delta.kind === 'thinking') type = 'thinking';
              }
            } catch {
              /* 兼容直接返回文本的适配器。 */
            }
            if (firstTokenTime === null && content.length)
              firstTokenTime = Date.now();
            if (type === 'thinking') accumulatedThinking += content;
            else accumulated += content;
            out.next({
              data: JSON.stringify({ type, runId: run.id, content }),
            });
          }),
        ),
        { defaultValue: undefined },
      );
      signal.throwIfAborted();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    const completedAt = new Date();
    const latencyMs =
      firstTokenTime === null ? null : firstTokenTime - startTime;
    const outcome = await finish({
      status: failure === undefined ? 'completed' : 'error',
      error: failure ?? null,
      output: failure === undefined ? accumulated : accumulated || null,
      thinkingOutput: accumulatedThinking || null,
      completedAt,
      latencyMs,
      firstTokenAt: firstTokenTime === null ? null : new Date(firstTokenTime),
    });
    if (!outcome) throw new Error('无法确认运行终态');
    if (outcome.status === 'completed') {
      out.next({
        data: JSON.stringify({
          type: 'complete',
          runId: run.id,
          output: accumulated,
          thinkingOutput: accumulatedThinking || null,
          latencyMs,
          totalMs: runDurationMs(run.startedAt, completedAt),
        }),
      });
    } else {
      out.next({
        data: JSON.stringify({
          type: outcome.status,
          runId: run.id,
          error: outcome.error ?? undefined,
        }),
      });
    }
  }
}
