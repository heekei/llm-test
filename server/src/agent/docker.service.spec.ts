import { Logger } from '@nestjs/common';
import Docker from 'dockerode';
import { Subject } from 'rxjs';
import { PassThrough, Readable } from 'stream';
import type {
  AgentChatParams,
  AgentTurnResponse,
} from '../llm/adapters/adapter.interface';
import { AgentService } from './agent.service';
import { DockerService } from './docker.service';

// ts-jest 的 CommonJS 转换不为 Dockerode 提供默认导出。
jest.mock('dockerode', () => ({
  __esModule: true,
  default: jest.requireActual<typeof Docker>('dockerode'),
}));

function dockerService(reservationOverrides?: { deleteMany?: jest.Mock }) {
  const sandboxReservation = {
    create: jest.fn().mockResolvedValue(undefined),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    findFirst: jest.fn().mockResolvedValue(null),
    ...reservationOverrides,
  };
  return new DockerService({
    $transaction: (
      write: (tx: {
        sandboxReservation: typeof sandboxReservation;
      }) => Promise<unknown>,
    ) => write({ sandboxReservation }),
    sandboxReservation,
  } as never);
}

const sandboxRun = { id: 'fixture', checkpoint: async () => {} };

function frame(type: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function mockDocker(stream: Readable, inspect: jest.Mock) {
  jest.spyOn(Docker.prototype, 'getContainer').mockReturnValue({
    exec: jest.fn().mockResolvedValue({
      start: jest.fn().mockResolvedValue(stream),
      inspect,
    }),
  } as unknown as Docker.Container);
  return dockerService();
}

function run(stream: Readable, inspect: jest.Mock) {
  return mockDocker(stream, inspect).execInContainer(
    'container',
    'exit 7',
    '/workspace',
    sandboxRun.checkpoint,
    100,
  );
}

const output = [frame(1, 'stdout'), frame(2, 'stderr')];

describe('DockerService.createContainer', () => {
  beforeEach(() => {
    jest.spyOn(Logger, 'log').mockImplementation(() => {});
    jest.spyOn(Logger, 'debug').mockImplementation(() => {});
    const fs = jest.requireActual<typeof import('fs/promises')>('fs/promises');
    jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('由 Docker 自动回收达到寿命的专用沙箱，不继承镜像入口', async () => {
    const container = {
      id: 'fixture',
      start: jest.fn().mockResolvedValue(undefined),
    } as unknown as Docker.Container;
    const create = jest
      .spyOn(Docker.prototype, 'createContainer')
      .mockImplementation(async () => container);

    await expect(
      dockerService().createContainer(
        'custom-sandbox',
        '/workspace',
        123,
        sandboxRun,
      ),
    ).resolves.toBe('fixture');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        Image: 'custom-sandbox',
        Entrypoint: ['sleep'],
        Cmd: ['123'],
        HostConfig: expect.objectContaining({ AutoRemove: true }),
      }),
    );
  });

  it('取消后拿到的容器不会启动且会被清理', async () => {
    const controller = new AbortController();
    const container = {
      id: 'fixture',
      start: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
    } as unknown as Docker.Container;
    jest.spyOn(Docker.prototype, 'getContainer').mockReturnValue(container);
    jest
      .spyOn(Docker.prototype, 'createContainer')
      .mockImplementation(async () => {
        controller.abort();
        return container;
      });
    const docker = dockerService();

    await expect(
      docker.createContainer(
        'fixture',
        '/workspace',
        300,
        sandboxRun,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(container.start).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  it('创建前检查拒绝运行时清理凭据，不发出 Docker 创建请求', async () => {
    const denied = new Error('运行已取消');
    const create = jest
      .spyOn(Docker.prototype, 'createContainer')
      .mockRejectedValue(new Error('不应调用'));
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });

    await expect(
      dockerService({ deleteMany }).createContainer(
        'fixture',
        '/workspace',
        300,
        {
          ...sandboxRun,
          checkpoint: async () => {
            throw denied;
          },
        },
      ),
    ).rejects.toBe(denied);
    expect(create).not.toHaveBeenCalled();
    expect(deleteMany).toHaveBeenCalledWith({
      where: { runId: sandboxRun.id },
    });
  });

  it.each([400, 404])(
    'Docker 明确以 %i 拒绝创建时撤销登记',
    async (statusCode) => {
      const rejected = Object.assign(new Error('创建请求无效'), { statusCode });
      jest
        .spyOn(Docker.prototype, 'createContainer')
        .mockRejectedValue(rejected);
      const deleteMany = jest.fn().mockResolvedValue({ count: 1 });

      await expect(
        dockerService({ deleteMany }).createContainer(
          'fixture',
          '/workspace',
          300,
          sandboxRun,
        ),
      ).rejects.toBe(rejected);
      expect(deleteMany).toHaveBeenCalledWith({
        where: { runId: sandboxRun.id },
      });
    },
  );

  it.each([
    { kind: '网络错误', error: new Error('创建响应丢失') },
    {
      kind: '超时',
      error: Object.assign(new Error('创建请求超时'), { code: 'ETIMEDOUT' }),
    },
    {
      kind: 'HTTP 500',
      error: Object.assign(new Error('Docker 服务错误'), { statusCode: 500 }),
    },
  ])('Docker 创建结果未知（$kind）时保留凭据', async ({ error }) => {
    jest.spyOn(Docker.prototype, 'createContainer').mockRejectedValue(error);
    const deleteMany = jest.fn();

    await expect(
      dockerService({ deleteMany }).createContainer(
        'fixture',
        '/workspace',
        300,
        sandboxRun,
      ),
    ).rejects.toMatchObject({ name: 'SandboxCleanupError', cause: error });
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    '创建结果未知时不确认取消，即使本地已感知取消为 %s',
    async (localAbort) => {
      const controller = new AbortController();
      jest
        .spyOn(Docker.prototype, 'createContainer')
        .mockImplementation(async () => {
          if (localAbort) controller.abort();
          throw new Error('创建响应丢失');
        });
      const agentTurn = jest.fn();
      const finish = jest.fn().mockResolvedValue({ status: 'cancelled' });
      const out = new Subject<{ data: string }>();
      const emit = jest.spyOn(out, 'next');
      const agent = new AgentService(
        { get: () => ({ agentTurn }) } as never,
        dockerService(),
        { getDefinitions: () => [] } as never,
      );

      await expect(
        agent.runAgent(
          { prompt: '测试' },
          { id: 'run', startedAt: new Date() },
          { providerId: 'provider', modelId: 'model' },
          {},
          '',
          out,
          controller.signal,
          finish,
          async () => {},
        ),
      ).rejects.toMatchObject({ name: 'SandboxCleanupError' });
      expect(finish).not.toHaveBeenCalled();
      expect(agentTurn).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    },
  );

  it('create 返回时若运行已失去租约，不启动沙箱', async () => {
    const expired = new Error('租约已失效');
    const checkpoint = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(expired);
    const container = {
      id: 'fixture',
      start: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
    } as unknown as Docker.Container;
    jest.spyOn(Docker.prototype, 'getContainer').mockReturnValue(container);
    jest
      .spyOn(Docker.prototype, 'createContainer')
      .mockResolvedValue(container);

    await expect(
      dockerService().createContainer('fixture', '/workspace', 300, {
        ...sandboxRun,
        checkpoint,
      }),
    ).rejects.toBe(expired);
    expect(container.start).not.toHaveBeenCalled();
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });

  it.each([404, 500])(
    '创建期间取消：仅 Docker 删除返回 404 可确认容器已不在（实际 %i）',
    async (statusCode) => {
      const controller = new AbortController();
      const container = {
        id: 'fixture',
        start: jest.fn().mockResolvedValue(undefined),
        remove: jest.fn().mockRejectedValue({ statusCode }),
      } as unknown as Docker.Container;
      jest.spyOn(Docker.prototype, 'getContainer').mockReturnValue(container);
      jest
        .spyOn(Docker.prototype, 'createContainer')
        .mockImplementation(async () => {
          controller.abort();
          return container;
        });
      const agentTurn = jest.fn();
      const finish = jest.fn().mockResolvedValue({ status: 'cancelled' });
      const out = new Subject<{ data: string }>();
      const events: Record<string, unknown>[] = [];
      out.subscribe(({ data }) => events.push(JSON.parse(data)));
      const agent = new AgentService(
        { get: () => ({ agentTurn }) } as never,
        dockerService(),
        { getDefinitions: () => [] } as never,
      );
      const run = agent.runAgent(
        { prompt: '测试' },
        { id: 'run', startedAt: new Date() },
        { providerId: 'provider', modelId: 'model' },
        {},
        '',
        out,
        controller.signal,
        finish,
        async () => {},
      );

      if (statusCode === 404) {
        await run;
        expect(finish).toHaveBeenCalledTimes(1);
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'cancelled' }),
        );
      } else {
        await expect(run).rejects.toMatchObject({
          name: 'SandboxCleanupError',
        });
        expect(finish).not.toHaveBeenCalled();
        expect(events).toEqual([]);
      }
      expect(agentTurn).not.toHaveBeenCalled();
      expect(container.start).not.toHaveBeenCalled();
    },
  );

  it('取消时中止已经在途的启动请求并清理容器', async () => {
    const controller = new AbortController();
    let starting!: () => void;
    const started = new Promise<void>((resolve) => (starting = resolve));
    const start = jest.fn((options?: Docker.ContainerStartOptions) => {
      starting();
      if (!options?.abortSignal) return Promise.resolve();
      return new Promise((_, reject) => {
        options.abortSignal!.addEventListener(
          'abort',
          () => reject(controller.signal.reason),
          { once: true },
        );
      });
    });
    const container = {
      id: 'fixture',
      start,
      stop: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
    } as unknown as Docker.Container;
    jest.spyOn(Docker.prototype, 'getContainer').mockReturnValue(container);
    jest
      .spyOn(Docker.prototype, 'createContainer')
      .mockImplementation(async () => container);
    const docker = dockerService();

    const result = docker.createContainer(
      'fixture',
      '/workspace',
      300,
      sandboxRun,
      controller.signal,
    );
    await started;
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(container.remove).toHaveBeenCalledWith({ force: true });
  });
});

it('没有沙箱凭据时，回收不会访问 Docker', async () => {
  const list = jest
    .spyOn(Docker.prototype, 'listContainers')
    .mockResolvedValue([]);
  try {
    await dockerService().reclaimOrphanedContainers();
    expect(list).not.toHaveBeenCalled();
  } finally {
    list.mockRestore();
  }
});

describe('DockerService.execInContainer', () => {
  beforeEach(() => {
    jest.spyOn(Logger, 'log').mockImplementation(() => {});
    jest.spyOn(Logger, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([0, 7])(
    '保留 Docker 报告的退出码 %i 及两路输出',
    async (exitCode) => {
      const inspect = jest
        .fn()
        .mockResolvedValue({ Running: false, ExitCode: exitCode });

      await expect(run(Readable.from(output), inspect)).resolves.toEqual({
        exitCode,
        stdout: 'stdout',
        stderr: 'stderr',
      });
    },
  );

  it.each([
    ['命令仍在运行', { Running: true, ExitCode: 0 }],
    ['没有退出码', { Running: false, ExitCode: null }],
    ['没有运行状态', { ExitCode: 0 }],
  ])('%s时不会报告成功', async (_reason, status) => {
    const inspect = jest.fn().mockResolvedValue(status);

    await expect(run(Readable.from(output), inspect)).resolves.toMatchObject({
      exitCode: -1,
      stdout: 'stdout',
      stderr: expect.stringContaining('stderr'),
    });
  });

  it.each([
    ['帧头', frame(1, 'truncated').subarray(0, 7)],
    ['帧载荷', frame(2, 'truncated').subarray(0, -1)],
  ])('流在%s中结束时不误报成功', async (_position, remainder) => {
    const inspect = jest
      .fn()
      .mockResolvedValue({ Running: false, ExitCode: 0 });

    await expect(
      run(Readable.from([...output, remainder]), inspect),
    ).resolves.toEqual({
      exitCode: -1,
      stdout: 'stdout',
      stderr: 'stderr\n[Docker] 执行输出包含不完整的帧',
    });
  });

  it('查询退出状态失败时保留输出及错误原因', async () => {
    const inspect = jest
      .fn()
      .mockRejectedValue(new Error('inspect unavailable'));

    await expect(run(Readable.from(output), inspect)).resolves.toMatchObject({
      exitCode: -1,
      stdout: 'stdout',
      stderr: expect.stringMatching(/^stderr\n.*inspect unavailable$/),
    });
  });

  it('查询退出状态超时时保留输出并取消查询', async () => {
    jest.useFakeTimers();
    const inspect = jest.fn<
      Promise<Docker.ExecInspectInfo>,
      [Docker.ExecInspectOptions]
    >(() => new Promise(() => {}));
    const result = run(Readable.from(output), inspect);

    await jest.advanceTimersByTimeAsync(100);

    await expect(result).resolves.toEqual({
      exitCode: -1,
      stdout: 'stdout',
      stderr: 'stderr\n[TIMEOUT]',
    });
    expect(inspect.mock.calls[0][0].abortSignal?.aborted).toBe(true);
  });

  it.each([
    ['读流超时', false],
    ['流提前关闭且未触发 end', true],
  ])('%s时保留已收到的两路输出并拒绝成功', async (_reason, closeEarly) => {
    jest.useFakeTimers();
    const stream = new PassThrough();
    const inspect = jest.fn();
    const result = run(stream, inspect);
    stream.write(Buffer.concat(output));

    if (closeEarly) {
      await jest.advanceTimersByTimeAsync(0);
      stream.destroy();
      expect(stream.readableEnded).toBe(false);
    }
    await jest.advanceTimersByTimeAsync(100);

    await expect(result).resolves.toEqual({
      exitCode: -1,
      stdout: 'stdout',
      stderr: 'stderr\n[TIMEOUT]',
    });
    expect(stream.destroyed).toBe(true);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('输出流报错时保留已收到的输出', async () => {
    jest.useFakeTimers();
    const stream = new PassThrough();
    const inspect = jest.fn();
    const result = run(stream, inspect);
    stream.write(Buffer.concat(output));
    await jest.advanceTimersByTimeAsync(0);
    stream.destroy(new Error('stream interrupted'));

    await expect(result).resolves.toMatchObject({
      exitCode: -1,
      stdout: 'stdout',
      stderr: expect.stringMatching(/^stderr\n.*stream interrupted$/),
    });
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each(['exec', 'start'] as const)(
    '把取消传给在途的 %s 请求',
    async (phase) => {
      const controller = new AbortController();
      const inspect = jest
        .fn()
        .mockResolvedValue({ Running: false, ExitCode: 0 });
      let notify!: () => void;
      const reached = new Promise<void>((resolve) => (notify = resolve));
      const request = <T>(
        currentPhase: typeof phase,
        value: T,
        abortSignal?: AbortSignal,
      ) => {
        if (currentPhase !== phase) return Promise.resolve(value);
        notify();
        if (!abortSignal) return Promise.resolve(value);
        return new Promise<T>((_, reject) => {
          abortSignal.addEventListener(
            'abort',
            () => reject(abortSignal.reason),
            { once: true },
          );
        });
      };
      const start = jest.fn(({ abortSignal }: Docker.ExecStartOptions) =>
        request('start', Readable.from(output), abortSignal),
      );
      jest.spyOn(Docker.prototype, 'getContainer').mockReturnValue({
        exec: ({ abortSignal }: Docker.ExecCreateOptions) =>
          request('exec', { start, inspect }, abortSignal),
      } as unknown as Docker.Container);
      const docker = dockerService();
      const result = docker.execInContainer(
        'container',
        'fixture',
        '/workspace',
        sandboxRun.checkpoint,
        100,
        controller.signal,
      );
      await reached;
      controller.abort();

      await expect(result).rejects.toBe(controller.signal.reason);
      if (phase === 'exec') expect(start).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
    },
  );

  it('取消正在读取的 Docker exec 输出，不等待执行超时', async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const stream = new PassThrough();
    const inspect = jest.fn();
    const docker = mockDocker(stream, inspect);
    const result = docker.execInContainer(
      'container',
      'fixture',
      '/workspace',
      sandboxRun.checkpoint,
      100,
      controller.signal,
    );
    const settled = jest.fn();
    void result.then(settled, settled);
    await jest.advanceTimersByTimeAsync(0);

    controller.abort();
    await jest.advanceTimersByTimeAsync(0);
    const immediate = settled.mock.calls.length;
    await jest.advanceTimersByTimeAsync(100);

    expect(immediate).toBe(1);
    expect(settled).toHaveBeenCalledWith(controller.signal.reason);
    expect(stream.destroyed).toBe(true);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('取消正在读取的 exec 退出状态请求', async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const inspect = jest.fn<
      Promise<Docker.ExecInspectInfo>,
      [Docker.ExecInspectOptions]
    >(() => new Promise(() => {}));
    const docker = mockDocker(Readable.from(output), inspect);
    const result = docker.execInContainer(
      'container',
      'fixture',
      '/workspace',
      sandboxRun.checkpoint,
      100,
      controller.signal,
    );
    const settled = jest.fn();
    void result.then(settled, settled);
    await jest.advanceTimersByTimeAsync(0);

    controller.abort();
    await jest.advanceTimersByTimeAsync(0);
    const inspectAborted = inspect.mock.calls[0][0].abortSignal?.aborted;
    await jest.advanceTimersByTimeAsync(100);

    expect(inspectAborted).toBe(true);
    expect(settled).toHaveBeenCalledWith(controller.signal.reason);
  });

  it.each(['持久化取消', '检查中本地取消', '检查失败'] as const)(
    'Agent 工具在 exec 创建在途时遇到%s，不启动命令',
    async (scenario) => {
      const controller = new AbortController();
      const error = new Error(scenario);
      const start = jest.fn().mockResolvedValue(Readable.from(output));
      const inspect = jest
        .fn()
        .mockResolvedValue({ Running: false, ExitCode: 0 });
      let readyToCheck = false;
      const exec = jest.fn(async () => {
        await Promise.resolve();
        readyToCheck = true;
        return { start, inspect };
      });
      jest.spyOn(Docker.prototype, 'getContainer').mockReturnValue({
        exec,
      } as unknown as Docker.Container);
      const docker = dockerService();
      const fs = jest.requireActual<typeof import('fs/promises')>('fs/promises');
      jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
      jest.spyOn(Logger, 'error').mockImplementation(() => {});
      jest.spyOn(docker, 'createContainer').mockResolvedValue('container');
      const destroy = jest
        .spyOn(docker, 'destroyContainer')
        .mockResolvedValue(undefined);
      const checkpoint = async () => {
        if (!readyToCheck) return;
        if (scenario === '检查中本地取消') {
          await Promise.resolve();
          controller.abort(error);
          return;
        }
        if (scenario === '持久化取消') controller.abort(error);
        throw error;
      };
      const agentTurn = jest.fn().mockResolvedValue({
        content: [{ type: 'tool_use', id: 'call', name: 'shell', input: {} }],
      });
      const finish = jest.fn(async ({ status, error }) => ({
        status: controller.signal.aborted ? 'cancelled' : status,
        error,
      }));
      const out = new Subject<{ data: string }>();
      const events: { type: string }[] = [];
      out.subscribe(({ data }) => events.push(JSON.parse(data)));
      const agent = new AgentService(
        { get: () => ({ agentTurn }) } as never,
        docker,
        {
          getDefinitions: () => [],
          getHandler: () => ({ toCommand: () => 'fixture' }),
        } as never,
      );

      await agent.runAgent(
        { prompt: '测试', maxIterations: 1 },
        { id: 'run', startedAt: new Date() },
        { providerId: 'provider', modelId: 'model' },
        { adapterType: 'stub' },
        '',
        out,
        controller.signal,
        finish,
        checkpoint,
      );

      expect(exec).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(finish).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'error', error: scenario }),
      );
      expect(events.map(({ type }) => type)).toEqual([
        'agent_iteration',
        'tool_call',
        scenario === '检查失败' ? 'error' : 'cancelled',
      ]);
    },
  );

  it('把 Docker 非零退出传播到 SSE、下一轮工具消息和持久化轨迹', async () => {
    const docker = mockDocker(
      Readable.from(output),
      jest.fn().mockResolvedValue({ Running: false, ExitCode: 7 }),
    );
    const fs = jest.requireActual<typeof import('fs/promises')>('fs/promises');
    jest.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    jest.spyOn(docker, 'createContainer').mockResolvedValue('container');
    jest.spyOn(docker, 'destroyContainer').mockResolvedValue(undefined);

    const agentTurn = jest
      .fn<Promise<AgentTurnResponse>, [AgentChatParams]>()
      .mockResolvedValueOnce({
        content: [{ type: 'tool_use', id: 'call', name: 'shell', input: {} }],
      })
      .mockResolvedValueOnce({ content: [{ type: 'text', text: '完成' }] });
    const finish = jest.fn().mockResolvedValue({ status: 'completed' });
    const out = new Subject<{ data: string }>();
    const events: { type: string }[] = [];
    out.subscribe(({ data }) => events.push(JSON.parse(data)));
    const agent = new AgentService(
      { get: () => ({ agentTurn }) } as unknown as ConstructorParameters<
        typeof AgentService
      >[0],
      docker,
      {
        getDefinitions: () => [],
        getHandler: () => ({ toCommand: () => 'exit 7' }),
      } as unknown as ConstructorParameters<typeof AgentService>[2],
    );

    await agent.runAgent(
      { prompt: '测试', maxIterations: 2 },
      { id: 'run', startedAt: new Date() },
      { providerId: 'provider', modelId: 'model' },
      { adapterType: 'stub' },
      '',
      out,
      new AbortController().signal,
      finish,
      async () => {},
    );

    const content = 'stdout\nstderr';
    expect(events.find(({ type }) => type === 'tool_result')).toMatchObject({
      toolCallId: 'call',
      result: content,
      isError: true,
    });
    expect(agentTurn.mock.calls[1][0].messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'call', content, is_error: true },
    ]);
    expect(JSON.parse(finish.mock.calls[0][0].agentTrace)).toContainEqual(
      expect.objectContaining({ toolCallId: 'call', content, isError: true }),
    );
  });
});
