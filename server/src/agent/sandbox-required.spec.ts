import { Logger } from '@nestjs/common';
import { Subject } from 'rxjs';
import { AgentService } from './agent.service';

afterEach(() => {
  jest.restoreAllMocks();
});

it('没有 Docker 沙箱就拒绝启动 Agent 运行，不发送模型请求或执行本地工具', async () => {
  jest.spyOn(Logger, 'error').mockImplementation(() => {});
  const finish = jest
    .fn()
    .mockImplementation(async ({ status, error }) => ({ status, error }));
  const getAdapter = jest.fn();
  const out = new Subject<{ data: string }>();
  const events: Record<string, unknown>[] = [];
  out.subscribe((e) => events.push(JSON.parse(e.data)));
  const agent = new AgentService(
    { get: getAdapter } as never,
    { isAvailable: () => false } as never,
    { getDefinitions: () => [] } as never,
  );
  await agent.runAgent(
    { prompt: '不执行' },
    { id: 'sandbox-unavailable-fixture' },
    { providerId: 'p', modelId: 'm' },
    {},
    'test',
    out,
    new AbortController().signal,
    finish,
    async () => {},
  );
  expect(getAdapter).not.toHaveBeenCalled();
  expect(finish).toHaveBeenCalledWith(
    expect.objectContaining({
      status: 'error',
      error: expect.stringContaining('Docker'),
    }),
  );
  expect(events.map((e) => e.type)).toEqual(['error']);
});
