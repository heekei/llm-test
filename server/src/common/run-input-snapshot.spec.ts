import type { Task } from '@prisma/client';
import {
  parseRunInputSnapshot,
  serializeRunInputSnapshot,
} from './run-input-snapshot';

const snapshot = {
  version: 1,
  mode: 'simple',
  prompt: '题面',
  systemPrompt: null,
  temperature: 0.7,
  maxTokens: 512,
  thinkingBudgetTokens: null,
  reasoningEffort: null,
  tools: null,
  maxIterations: null,
  agentTimeoutSec: null,
  dockerImage: null,
  attachmentFiles: null,
};

it('只有数据库 NULL 表示旧运行未保存输入', () => {
  expect(parseRunInputSnapshot(null)).toBeNull();
  expect(parseRunInputSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
});

it('保留普通运行显式选定的目标档位，且不覆盖旧的任务配置', () => {
  const input = { ...snapshot, reasoningEffort: 'high', targetReasoningEffort: 'low' };
  expect(parseRunInputSnapshot(JSON.stringify(input))).toEqual(input);
});

it.each([
  '{',
  'null',
  '{}',
  ...[
    { version: 2 },
    { systemPrompt: 1 },
    { tools: [42] },
    { attachmentFiles: [{}] },
    { temperature: '0.7' },
    { targetReasoningEffort: 'max' },
    { mode: 'agentic', targetReasoningEffort: 'high' },
  ].map((patch) => JSON.stringify({ ...snapshot, ...patch })),
])('损坏或未知版本不能作为有效运行配置：%s', (raw) => {
  expect(() => parseRunInputSnapshot(raw)).toThrow();
});

it('旧任务工作区文件名冲突时拒绝新建运行，仍能回看已有快照', async () => {
  const attachmentFiles = ['Café.txt', 'CAFÉ.TXT'].map(
    (originalName, index) => ({
      filename: `upload-${index}.txt`,
      originalName,
      mimeType: 'text/plain',
    }),
  );
  const data = { ...snapshot, attachmentFiles };
  const task: Task = {
    ...data,
    id: 'legacy-task',
    title: '旧任务',
    description: null,
    defaultTargets: null,
    criteria: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    attachmentFiles: JSON.stringify(attachmentFiles),
  };

  await expect(serializeRunInputSnapshot(task)).rejects.toThrow('请先重命名');
  expect(parseRunInputSnapshot(JSON.stringify(data))).toEqual(data);
});
