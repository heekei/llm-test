import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { lastValueFrom, of, Subject, tap, timeout, toArray } from 'rxjs';
import { TasksService } from './tasks.service';

const file = {
  filename: 'upload.csv',
  originalName: '示例.csv',
  mimeType: 'text/csv',
};
const original = {
  version: 1,
  prompt: '旧问题',
  systemPrompt: '旧约束',
  temperature: 0,
  maxTokens: 100,
  reasoningEffort: 'high',
  thinkingBudgetTokens: null,
  tools: ['read_file'],
  maxIterations: 2,
  agentTimeoutSec: 30,
  dockerImage: null,
  attachmentFiles: [file],
};

function fixture(mode: 'simple' | 'agentic') {
  const task = {
    ...original,
    mode,
    tools: JSON.stringify(original.tools),
    attachmentFiles: JSON.stringify([file]),
    title: '不要保存',
    defaultTargets: '[]',
  };
  const startedAt = new Date(Date.now() - 3000);
  const db = {
    $transaction: (operations: Promise<unknown>[]) => Promise.all(operations),
    task: { findUnique: jest.fn().mockResolvedValue(task) },
    taskRun: {
      create: jest.fn().mockImplementation(({ data }) => ({
        ...data,
        id: data.modelId,
        startedAt,
      })),
      update: jest.fn(),
    },
    provider: {
      findUnique: jest.fn().mockResolvedValue({
        adapterType: 'openai',
        apiKey: 'encrypted-test-key',
      }),
    },
  };
  const chat = jest.fn().mockReturnValue(of('answer'));
  const agent = jest.fn().mockResolvedValue(undefined);
  const finish = jest.fn(
    async (
      id: string,
      data: { status: string; error?: string },
    ): Promise<{ status: string; error?: string } | null> => {
      await db.taskRun.update({ where: { id }, data });
      return { status: data.status, error: data.error };
    },
  );
  const service = new TasksService(
    db as never,
    { decrypt: () => 'synthetic-key' } as never,
    { get: () => ({ streamChat: chat }) } as never,
    { runAgent: agent } as never,
    {
      claimFields: () => ({
        executionOwner: 'fixture',
        leaseExpiresAt: new Date(),
      }),
      checkpoint: async () => {},
      track: () => new AbortController().signal,
      release: () => {},
      finish,
    } as never,
  );
  return { task, startedAt, db, chat, agent, finish, service };
}

it.each([
  ['没有目标', []],
  ['目标超过上限', Array.from({ length: 9 }, (_, index) => `model-${index}`)],
  ['目标重复', ['model', 'model']],
])('直接调用时%s也以错误结束，不创建运行', async (_, models) => {
  const { db, service } = fixture('simple');
  const targets = models.map((modelId) => ({ modelId, providerId: 'p' }));
  const events = await lastValueFrom(
    service
      .runTaskStream('task', targets)
      .pipe(timeout({ each: 250 }), toArray()),
  );
  expect(events.map((event) => JSON.parse(event.data))).toEqual([
    { type: 'error', error: expect.any(String) },
  ]);
  expect(db.taskRun.create).not.toHaveBeenCalled();
});

it('无法保存单条运行的终态时立即发送对应错误，不等待其他运行', async () => {
  const { db, chat, service } = fixture('simple');
  const pending = new Subject<string>();
  chat.mockImplementation(({ modelId }) =>
    modelId === 'failed' ? of('answer') : pending,
  );
  db.taskRun.update.mockImplementation(async ({ where }) => {
    if (where.id === 'failed') throw new Error('保存测试运行失败');
  });
  const events: { type: string; runId?: string; error?: string }[] = [];
  const targets = ['failed', 'pending'].map((modelId) => ({
    modelId,
    providerId: 'p',
  }));
  const finished = lastValueFrom(
    service.runTaskStream('task', targets).pipe(
      tap(({ data }) => events.push(JSON.parse(data))),
      toArray(),
    ),
  );

  await new Promise<void>((resolve) => setImmediate(resolve));
  const beforePendingFinishes = events.slice();
  pending.complete();
  await finished;

  const error = {
    type: 'status_unconfirmed',
    runId: 'failed',
    error: '无法确认运行终态，请查看最新运行状态',
  };
  expect(beforePendingFinishes).toContainEqual(error);
  expect(beforePendingFinishes.some((event) => event.type === 'done')).toBe(
    false,
  );
  expect(events.some((event) => event.type === 'error')).toBe(false);
  expect(events.filter((event) => event.type === 'status_unconfirmed')).toEqual(
    [error],
  );
  expect(events.slice(-2)).toEqual([
    expect.objectContaining({ type: 'complete', runId: 'pending' }),
    { type: 'done' },
  ]);
});

it.each(['simple', 'agentic'] as const)(
  '%s：创建每条运行时冻结请求配置，不带供应商凭据或评审状态',
  async (mode) => {
    const { db, service, chat, agent } = fixture(mode);
    const targets = ['first', 'second'].map((modelId) => ({
      modelId,
      providerId: 'p',
    }));
    const dir = mkdtempSync(join(tmpdir(), 'run-attachment-'));
    const bytes = '库存,37';
    mkdirSync(join(dir, 'uploads'));
    writeFileSync(join(dir, 'uploads', file.filename), bytes);
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      await lastValueFrom(
        service.runTaskStream('task', targets).pipe(toArray()),
      );
    } finally {
      cwd.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(db.taskRun.create).toHaveBeenCalledTimes(2);
    const calls = db.taskRun.create.mock.calls;
    for (const [{ data }] of calls) {
      expect(data.inputSnapshot).not.toContain(bytes);
      const attachment =
        mode === 'agentic'
          ? {
              ...file,
              sha256: createHash('sha256').update(bytes).digest('hex'),
            }
          : file;
      expect(JSON.parse(data.inputSnapshot)).toEqual({
        ...original,
        mode,
        attachmentFiles: [attachment],
      });
    }
    expect(mode === 'simple' ? chat : agent).toHaveBeenCalledTimes(2);
  },
);

it('失去写入权且没有已确认终态时只通知复查，不发布完成或中断', async () => {
  const { finish, service } = fixture('simple');
  finish.mockResolvedValueOnce(null);
  const events = await lastValueFrom(
    service
      .runTaskStream('task', [{ providerId: 'p', modelId: 'm' }])
      .pipe(toArray()),
  );
  expect(events.map(({ data }) => JSON.parse(data).type)).toEqual([
    'created',
    'delta',
    'status_unconfirmed',
    'done',
  ]);
  expect(JSON.parse(events[2].data).runId).toBe('m');
});

it('把可取消的信号交给实际推理请求', async () => {
  const { chat, service } = fixture('simple');
  await lastValueFrom(
    service
      .runTaskStream('task', [{ modelId: 'm', providerId: 'p' }])
      .pipe(toArray()),
  );
  expect(chat.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
});

it('普通模式 SSE 与历史记录的总耗时均从已保存的开始时刻计算，不是首个片段延迟', async () => {
  const { db, startedAt, service } = fixture('simple');
  const events = await lastValueFrom(
    service
      .runTaskStream('task', [{ modelId: 'm', providerId: 'p' }])
      .pipe(toArray()),
  );
  const { completedAt } = db.taskRun.update.mock.calls[0][0].data;
  const totalMs = completedAt.getTime() - startedAt.getTime();
  expect(
    events.map((e) => JSON.parse(e.data)).find((e) => e.type === 'complete')
      .totalMs,
  ).toBe(totalMs);
  db.task.findUnique.mockResolvedValue({
    runs: [
      { startedAt, completedAt, latencyMs: 7 },
      { startedAt: null, completedAt, latencyMs: 99 },
    ],
  });
  expect((await service.findOne('task')).runs.map((r) => r.totalMs)).toEqual([
    totalMs,
    null,
  ]);
});
