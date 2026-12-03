// Run from the repository root: node --experimental-strip-types --test web/tests/task-draft-format.node.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeTaskDraft, encodeTaskDraft, MAX_DRAFT_BYTES, type TaskDraft } from '../src/utils/taskDraft.ts';

const empty: TaskDraft = {
  title: '', description: '', systemPrompt: '', prompt: '',
  criteria: [], targets: [], attachmentNames: [],
};
const target = { providerId: 'p1', providerName: 'Example', modelId: 'm1' };
const criterion = { kind: 'required' as const, text: '' };
const file = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ format: 'llm-test/task-draft', version: 1, ...empty, ...fields });

test('导出只包含白名单字段，原样恢复题面及未完成的标准', () => {
  const clean: TaskDraft = {
    ...empty,
    description: '备忘录',
    systemPrompt: '示例路径 /tmp/file 只是题面文本',
    temperature: 0,
    maxTokens: 1,
    thinkingBudgetTokens: 128001,
    reasoningEffort: 'high',
    criteria: [criterion, criterion, { kind: 'quality', text: '  保留空白  ' }],
    targets: [target],
    attachmentNames: ['说明文档.md'],
  };
  const withExtra = {
    ...clean,
    format: 'other', version: 99,
    apiKey: 'credential', requestId: 'receipt', mode: 'agentic', dockerImage: 'image',
    attachmentFiles: [{ originalName: '说明文档.md', filename: 'storage-key', data: 'data:text/plain,private' }],
    criteria: [{ ...criterion, path: '/local/file' }, ...clean.criteria.slice(1)],
    targets: [{ ...target, apiKey: 'credential' }],
  };
  const raw = encodeTaskDraft(withExtra);
  assert.deepEqual(JSON.parse(raw), { format: 'llm-test/task-draft', version: 1, ...clean });
  assert.deepEqual(decodeTaskDraft(raw), clean);
});

test('数值控件的空值及清空的推理强度不写入文件', () => {
  const formState = {
    ...empty,
    temperature: null,
    maxTokens: undefined,
    thinkingBudgetTokens: null,
    reasoningEffort: '',
  } as unknown as TaskDraft;
  const raw = encodeTaskDraft(formState);
  assert.deepEqual(JSON.parse(raw), JSON.parse(file()));
  assert.deepEqual(decodeTaskDraft(raw), empty);
});

test('拒绝伪装协议、类型错误、列表超限及任何额外字段', () => {
  for (const fields of [
    { format: 'other' }, { version: '1' }, { version: 2 }, { version: undefined },
    { title: undefined }, { title: 42 }, { prompt: null }, { criteria: null },
    { criteria: [{ kind: 'other', text: '' }] }, { criteria: [{ kind: 'quality', text: false }] },
    { targets: [{ ...target, modelId: 42 }] }, { targets: Array(9).fill(target) },
    { criteria: Array(9).fill(criterion) }, { attachmentNames: [{ originalName: 'report.md' }] },
    { apiKey: 'credential' }, { requestId: 'receipt' }, { attachmentFiles: [] },
    { mode: 'agentic' }, { tools: [] }, { maxIterations: 1 }, { dockerImage: 'image' },
    { targets: [{ ...target, apiBaseUrl: 'https://example.invalid' }] },
    { criteria: [{ ...criterion, requestId: 'receipt' }] }, { ['__proto__']: {} },
  ]) {
    assert.throws(() => decodeTaskDraft(file(fields)), JSON.stringify(fields));
  }
  for (const raw of ['{', 'null', '[]']) assert.throws(() => decodeTaskDraft(raw), raw);
});

test('只接受表单支持的推理参数范围和类型', () => {
  for (const fields of [
    { temperature: -0.1 }, { temperature: 2.1 }, { temperature: '1' }, { temperature: null },
    { maxTokens: 0 }, { maxTokens: 1.5 }, { maxTokens: 128001 },
    { thinkingBudgetTokens: 1023 }, { thinkingBudgetTokens: 1024.5 }, { thinkingBudgetTokens: 9007199254740992 },
    { reasoningEffort: 'excessive' }, { reasoningEffort: 1 },
  ]) assert.throws(() => decodeTaskDraft(file(fields)), JSON.stringify(fields));
  assert.throws(() => encodeTaskDraft({ ...empty, temperature: Infinity }));
  assert.throws(() => decodeTaskDraft(file({ temperature: 0 }).replace('"temperature":0', '"temperature":1e999')));
});

test('附件只允许安全显示名，不保存原件或路径', () => {
  for (const name of ['../report.md', 'dir\\report.md', 'C:report.md', '/tmp/report.md',
    'data:text/plain,private', 'file:///tmp/report.md', '.', '..', 'NUL.txt', '',
    'report.md\n', `report${String.fromCharCode(0x202e)}md.txt`, 'report.md.']) {
    assert.throws(() => encodeTaskDraft({ ...empty, attachmentNames: [name] }), name);
    assert.throws(() => decodeTaskDraft(file({ attachmentNames: [name] })), name);
  }
});

test('草稿保留逐模型档位，仍可读取没有档位的旧目标', () => {
  const specified = { ...target, reasoningEffort: 'low' as const };
  const draft = { ...empty, targets: [specified, { ...target, modelId: 'legacy' }] };
  assert.deepEqual(decodeTaskDraft(encodeTaskDraft(draft)), draft);
  assert.deepEqual(decodeTaskDraft(file({ targets: [target] })).targets, [target]);
});

test('拒绝草稿中的无效逐模型档位', () => {
  for (const reasoningEffort of ['xhigh', '', null, 2]) {
    const targets = [{ ...target, reasoningEffort }];
    assert.throws(() => decodeTaskDraft(file({ targets })));
  }
});

test('已选目标的 providerId 和 modelId 必须非空且组合唯一', () => {
  const distinct = [target, { ...target, providerId: 'p2' }, { ...target, modelId: 'm2' }];
  assert.deepEqual(decodeTaskDraft(file({ targets: distinct })).targets, distinct);
  for (const targets of [
    [{ ...target, providerId: '' }],
    [{ ...target, modelId: '  ' }],
    [target, { ...target, providerName: 'Renamed' }],
  ]) {
    assert.throws(() => decodeTaskDraft(file({ targets })));
    assert.throws(() => encodeTaskDraft({ ...empty, targets }));
  }
});

test('附件显示名列表最多 128 项，超限时拒绝整个草稿', () => {
  const names = Array.from({ length: 129 }, (_, i) => `说明-${i}.md`);
  const allowed = { ...empty, attachmentNames: names.slice(0, 128) };
  assert.deepEqual(decodeTaskDraft(encodeTaskDraft(allowed)), allowed);
  assert.throws(() => decodeTaskDraft(file({ attachmentNames: names })));
  assert.throws(() => encodeTaskDraft({ ...empty, attachmentNames: names }));
});

test('导出和导入均以 UTF-8 字节检查 1 MiB 上限', () => {
  assert.equal(MAX_DRAFT_BYTES, 1024 * 1024);
  const remaining = MAX_DRAFT_BYTES - Buffer.byteLength(encodeTaskDraft(empty));
  const prompt = '字'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
  const raw = encodeTaskDraft({ ...empty, prompt });
  assert.equal(Buffer.byteLength(raw), MAX_DRAFT_BYTES);
  assert.equal(decodeTaskDraft(raw).prompt, prompt);
  assert.throws(() => encodeTaskDraft({ ...empty, prompt: prompt + '字' }));
  assert.throws(() => decodeTaskDraft(raw + ' '));
});
