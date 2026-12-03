import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Subject } from 'rxjs';
import { AgentService } from './agent.service';

it('Agent 模式实时总耗时以运行记录起止时间为准，与历史值一致', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-workspace-'));
  const run = {
    id: basename(dir).slice('agent-workspace-'.length),
    startedAt: new Date(Date.now() - 3000),
  };
  const finish = jest.fn().mockResolvedValue({ status: 'completed' });
  const events: Record<string, unknown>[] = [];
  const out = new Subject<{ data: string }>();
  out.subscribe((e) => events.push(JSON.parse(e.data)));
  const agent = new AgentService(
    {
      get: () => ({
        agentTurn: () => ({ content: [{ type: 'text', text: '完成' }] }),
      }),
    } as never,
    {
      isAvailable: () => true,
      createContainer: async () => 'fixture',
      destroyContainer: async () => {},
    } as never,
    { getDefinitions: () => [] } as never,
  );
  try {
    await agent.runAgent(
      { prompt: '问题' },
      run,
      { providerId: 'p', modelId: 'm' },
      {},
      'test',
      out,
      new AbortController().signal,
      finish,
      async () => {},
    );
    expect(events.find((e) => e.type === 'complete')?.totalMs).toBe(
      finish.mock.calls[0][0].completedAt.getTime() - run.startedAt.getTime(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
