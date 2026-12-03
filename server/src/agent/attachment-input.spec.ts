import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Subject } from 'rxjs';
import { AgentService } from './agent.service';

it.each([false, true])(
  'Agent 只使用快照匹配的原件（文件被替换：%s）',
  async (changed) => {
    const root = await mkdtemp(join(tmpdir(), 'attachment-input-'));
    const workspace = await mkdtemp(join(tmpdir(), 'agent-workspace-'));
    const src = join(root, 'uploads', 'reference.txt');
    const original = '合同原件：付款日为十月十日。';
    const file = {
      filename: 'reference.txt',
      originalName: '约定.txt',
      mimeType: 'text/plain',
      sha256: createHash('sha256').update(original).digest('hex'),
    };
    const snap = {
      version: 1,
      mode: 'agentic',
      prompt: '概述付款日',
      systemPrompt: null,
      temperature: 0,
      maxTokens: 100,
      thinkingBudgetTokens: null,
      reasoningEffort: null,
      tools: [],
      maxIterations: 1,
      agentTimeoutSec: 30,
      dockerImage: null,
      attachmentFiles: [file],
    };
    const model = jest.fn().mockResolvedValue({
      content: [{ type: 'text', text: '回答' }],
    });
    const destroy = jest.fn();
    const finish = jest.fn(({ status }: { status: string }) =>
      Promise.resolve({ status }),
    );
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      await mkdir(join(root, 'uploads'));
      await writeFile(src, original);
      const agent = new AgentService(
        { get: () => ({ agentTurn: model }) } as never,
        {
          isAvailable: () => true,
          createContainer: async () => {
            if (changed) await writeFile(src, '后来修改的文件');
            return 'fixture';
          },
          destroyContainer: destroy,
        } as never,
        { getDefinitions: () => [] } as never,
      );
      await agent.runAgent(
        { prompt: snap.prompt },
        {
          id: basename(workspace).slice('agent-workspace-'.length),
          startedAt: new Date(),
          inputSnapshot: JSON.stringify(snap),
        },
        { providerId: 'fixture', modelId: 'model' },
        {},
        '',
        new Subject(),
        new AbortController().signal,
        finish,
        async () => {},
      );
      expect(destroy).toHaveBeenCalledTimes(1);
      if (changed) {
        expect(model).not.toHaveBeenCalled();
        expect(finish).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'error' }),
        );
        await expect(
          readFile(join(workspace, file.originalName)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } else {
        expect(model).toHaveBeenCalledTimes(1);
        expect(await readFile(join(workspace, file.originalName), 'utf8')).toBe(
          original,
        );
        expect(finish).toHaveBeenCalledWith(
          expect.objectContaining({ status: 'completed' }),
        );
      }
    } finally {
      cwd.mockRestore();
      await Promise.all(
        [root, workspace].map((dir) =>
          rm(dir, { recursive: true, force: true }),
        ),
      );
    }
  },
);
