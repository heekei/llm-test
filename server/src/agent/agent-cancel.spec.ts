import { Logger } from '@nestjs/common';
import * as fs from 'fs/promises';
import { Subject } from 'rxjs';
import type {
  AgentChatParams,
  AgentTurnResponse,
} from '../llm/adapters/adapter.interface';
import { AgentService } from './agent.service';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function fixture() {
  const controller = new AbortController();
  const { signal } = controller;
  const agentTurn = jest.fn<Promise<AgentTurnResponse>, [AgentChatParams]>();
  const createContainer = jest.fn().mockResolvedValue('fixture');
  const execInContainer = jest.fn();
  const destroyContainer = jest.fn().mockResolvedValue(undefined);
  const checkpoint = jest.fn().mockResolvedValue(undefined);
  const finish = jest
    .fn()
    .mockImplementation(async ({ status }) => ({ status }));
  const out = new Subject<{ data: string }>();
  const events: Record<string, unknown>[] = [];
  out.subscribe(({ data }) => events.push(JSON.parse(data)));
  const service = new AgentService(
    { get: () => ({ agentTurn }) } as never,
    {
      isAvailable: () => true,
      createContainer,
      execInContainer,
      destroyContainer,
    } as never,
    {
      getDefinitions: () => [],
      getHandler: () => ({ toCommand: () => 'fixture' }),
    } as never,
  );
  const run = () =>
    service.runAgent(
      { prompt: '测试' },
      { id: 'run', startedAt: new Date() },
      { providerId: 'provider', modelId: 'model' },
      {},
      '',
      out,
      signal,
      finish,
      checkpoint,
    );
  return {
    controller,
    signal,
    agentTurn,
    createContainer,
    execInContainer,
    destroyContainer,
    finish,
    checkpoint,
    events,
    run,
  };
}

const completedTurn = {
  content: [{ type: 'text' as const, text: '结果' }],
};

beforeEach(() => {
  jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
  jest.spyOn(Logger, 'log').mockImplementation(() => {});
  jest.spyOn(Logger, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

it('中止正在执行的模型请求，发送持久化取消结果', async () => {
  const f = fixture();
  const started = deferred();
  const upstreamAborted = jest.fn();
  f.agentTurn.mockImplementation(({ signal }) => {
    started.resolve();
    return new Promise((resolve, reject) => {
      if (!signal) {
        resolve(completedTurn);
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          upstreamAborted();
          reject(signal.reason);
        },
        { once: true },
      );
    });
  });
  f.finish.mockResolvedValue({ status: 'cancelled', error: '已取消' });
  const running = f.run();
  await started.promise;
  f.controller.abort();
  await running;

  expect(upstreamAborted).toHaveBeenCalledTimes(1);
  expect(f.destroyContainer).toHaveBeenCalledTimes(1);
  expect(f.events.at(-1)).toMatchObject({
    type: 'cancelled',
    runId: 'run',
    error: '已取消',
  });
});

it('工具执行中取消会立即销毁容器，不等待工具结束，也不启动后续工作', async () => {
  const f = fixture();
  const started = deferred();
  const release = deferred();
  f.agentTurn
    .mockResolvedValueOnce({
      content: [
        { type: 'text', text: '部分结果' },
        { type: 'thinking', thinking: '部分思考' },
        { type: 'tool_use', id: 'first', name: 'shell', input: {} },
        { type: 'tool_use', id: 'second', name: 'shell', input: {} },
      ],
    })
    .mockResolvedValue(completedTurn);
  f.execInContainer.mockImplementation(async () => {
    started.resolve();
    await release.promise;
    return { stdout: '工具结果', stderr: '', exitCode: 0 };
  });
  f.finish.mockResolvedValue({ status: 'cancelled', error: '已取消' });
  const running = f.run();
  await started.promise;
  f.controller.abort();
  const immediatelyDestroyed = f.destroyContainer.mock.calls.length;
  release.resolve();
  await running;

  expect(immediatelyDestroyed).toBe(1);
  expect(f.destroyContainer).toHaveBeenCalledTimes(1);
  expect(f.execInContainer).toHaveBeenCalledTimes(1);
  expect(f.execInContainer.mock.calls[0].at(-1)).toBe(f.signal);
  expect(f.agentTurn).toHaveBeenCalledTimes(1);
  expect(f.events.some((event) => event.type === 'tool_result')).toBe(false);
  expect(f.events.at(-1)).toMatchObject({
    type: 'cancelled',
    output: '部分结果',
    thinkingOutput: '部分思考',
  });
});

it('取消时若容器创建已在途，清理迟到的容器而不调用模型', async () => {
  const f = fixture();
  const started = deferred();
  const release = deferred();
  f.createContainer.mockImplementation(async () => {
    started.resolve();
    await release.promise;
    return 'late-container';
  });
  f.agentTurn.mockResolvedValue(completedTurn);
  f.finish.mockResolvedValue({ status: 'cancelled' });
  const running = f.run();
  await started.promise;
  f.controller.abort();
  release.resolve();
  await running;

  expect(f.createContainer.mock.calls[0].at(-1)).toBe(f.signal);
  expect(f.destroyContainer).toHaveBeenCalledWith('late-container', 'run');
  expect(f.agentTurn).not.toHaveBeenCalled();
});

it('取消时删除失败不会确认终态，也不会产生未处理的异步拒绝', async () => {
  const f = fixture();
  const started = deferred();
  const release = deferred();
  const cleanupError = new Error('无法确认沙箱 fixture 已删除');
  f.agentTurn.mockImplementation(async () => {
    started.resolve();
    await release.promise;
    return completedTurn;
  });
  f.destroyContainer.mockRejectedValue(cleanupError);
  const running = f.run();
  const assertion = expect(running).rejects.toBe(cleanupError);
  await started.promise;
  f.controller.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  release.resolve();
  await assertion;

  expect(f.finish).not.toHaveBeenCalled();
  expect(f.events.map(({ type }) => type)).toEqual(['agent_iteration']);
});

it.each(['agentTurn', 'execInContainer'] as const)(
  '在 %s 检查到其他进程已取消后不启动该操作',
  async (operation) => {
    const f = fixture();
    f.agentTurn
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use', id: 'first', name: 'shell', input: {} }],
      })
      .mockResolvedValue(completedTurn);
    f.execInContainer.mockResolvedValue({
      stdout: '',
      stderr: '',
      exitCode: 0,
    });
    f.checkpoint.mockResolvedValueOnce(undefined);
    if (operation === 'agentTurn')
      f.checkpoint.mockResolvedValueOnce(undefined);
    f.checkpoint.mockImplementation(async () => {
      await Promise.resolve();
      f.controller.abort();
    });
    f.finish.mockResolvedValue({ status: 'cancelled' });
    await f.run();

    expect(f[operation]).toHaveBeenCalledTimes(
      operation === 'agentTurn' ? 1 : 0,
    );
    expect(f.events.at(-1)).toMatchObject({ type: 'cancelled' });
  },
);

it('生命周期无法裁定终态时不会广播终态', async () => {
  const f = fixture();
  f.agentTurn.mockResolvedValue(completedTurn);
  f.finish.mockResolvedValue(null);

  await expect(f.run()).rejects.toThrow('无法确认运行终态');
  expect(f.events.map(({ type }) => type)).toEqual([
    'agent_iteration',
    'delta',
  ]);
});

it.each(['cancelled', 'interrupted'])(
  '成功回包与 %s 终态竞争时信任数据库',
  async (status) => {
    const f = fixture();
    f.agentTurn.mockResolvedValue(completedTurn);
    f.finish.mockResolvedValue({ status, error: '已终止' });
    await f.run();

    expect(f.finish).toHaveBeenCalledTimes(1);
    expect(f.finish).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed', output: '结果' }),
    );
    expect(f.events.at(-1)).toMatchObject({
      type: status,
      runId: 'run',
      error: '已终止',
    });
    expect(f.events.some((event) => event.type === 'complete')).toBe(false);
  },
);
