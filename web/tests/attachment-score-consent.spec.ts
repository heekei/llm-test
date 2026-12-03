import { expect, test, type Page } from '@playwright/test';
import type { RunInputSnapshot } from '../src/types';

const createdAt = '2026-01-02T12:00:00Z';
const provider = { id: 'p', name: 'Example provider' };
const otherProvider = { id: 'q', name: 'Other provider' };
const judges = [
  { id: 'judge-a', providerId: provider.id, provider, modelId: 'judge-a-id', name: 'Judge A' },
  { id: 'judge-b', providerId: provider.id, provider, modelId: 'judge-b-id', name: 'Judge B' },
  { id: 'judge-c', providerId: otherProvider.id, provider: otherProvider, modelId: 'judge-a-id', name: 'Judge C' },
];
const original = { filename: 'stored.txt', originalName: 'original-notes.txt', mimeType: 'text/plain', sha256: 'a'.repeat(64) };
const secondFile = { filename: 'stored.csv', originalName: 'original-table.csv', mimeType: 'text/csv', sha256: 'b'.repeat(64) };
const current = { filename: 'replacement.txt', originalName: 'edited-task-only.txt', mimeType: 'text/plain' };
const task = { id: 'consent', title: 'Attachment scoring', prompt: 'Edited task', temperature: 0, maxTokens: 100, createdAt, attachmentFiles: [current] };
const snapshot: RunInputSnapshot = {
  version: 1, prompt: 'Original task', systemPrompt: null, temperature: 0, maxTokens: 100,
  thinkingBudgetTokens: null, reasoningEffort: null, mode: 'agentic', tools: null, maxIterations: 5,
  agentTimeoutSec: 120, dockerImage: null, attachmentFiles: [original, secondFile],
};
const run = { id: 'first-run', taskId: task.id, provider, modelId: 'Test model A', output: 'Answer', inputSnapshot: snapshot, status: 'completed', createdAt };
const secondRun = { ...run, id: 'second-run', modelId: 'Test model B', inputSnapshot: { ...snapshot, attachmentFiles: [secondFile] } };
let submissions: { id: string; body: unknown }[];

async function loadRuns(page: Page, runs: (typeof run)[]) {
  await page.route(`**/api/tasks/${task.id}`, route => route.fulfill({ json: { ...task, runs } }));
  await page.goto(`/tasks/${task.id}`);
}

function runCard(page: Page, model: string) {
  return page.locator('.past-run-item').filter({ has: page.getByText(model, { exact: true }) });
}

async function openScoring(page: Page, model: string) {
  const card = runCard(page, model);
  const button = card.getByRole('button', { name: 'AI Score', exact: true });
  if (!await button.isVisible()) await card.getByRole('button', { name: new RegExp(model) }).click();
  await button.click();
  return page.getByRole('dialog', { name: 'AI Score' });
}

async function selectJudge(page: Page, name: string) {
  await page.getByRole('dialog', { name: 'AI Score' }).getByRole('combobox').press('Enter');
  await page.getByRole('option', { name, exact: true }).click();
}

test.beforeEach(async ({ page }) => {
  submissions = [];
  await page.route(/^https?:\/\/[^/]+\/api\//, route => route.abort());
  await page.route('**/api/providers', route => route.fulfill({ json: [provider, otherProvider] }));
  await page.route('**/api/models', route => route.fulfill({ json: judges }));
  await page.route('**/api/runs/*/ai-score-status', route => route.fulfill({ json: { processing: false } }));
  await page.route(/\/api\/runs\/[^/]+\/ai-score$/, route => {
    submissions.push({ id: new URL(route.request().url()).pathname.split('/').at(-2)!, body: route.request().postDataJSON() });
    return route.fulfill({ json: { processing: false } });
  });
});

test('只在选定裁判并明确同意后允许发送原附件，换裁判、换运行或重开要重新同意', async ({ page }) => {
  await loadRuns(page, [run, secondRun]);
  const dialog = await openScoring(page, run.modelId);
  const consent = dialog.getByRole('checkbox', { name: 'I agree to send these complete original attachments to the selected judge provider.' });
  const submit = dialog.getByRole('button', { name: 'Start AI Score' });
  await expect(dialog.getByText(original.originalName, { exact: true })).toBeVisible();
  await expect(dialog.getByText(secondFile.originalName, { exact: true })).toBeVisible();
  await expect(dialog.getByText(current.originalName, { exact: true })).toHaveCount(0);
  await expect(dialog.getByText(/64 KiB/)).toBeVisible();
  await expect(consent).toBeDisabled();
  await selectJudge(page, judges[0].name);
  await expect(dialog.getByText(/Example provider \/ Judge A/)).toBeVisible();
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await consent.check();
  await expect(submit).toBeEnabled();
  await selectJudge(page, judges[1].name);
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await consent.check();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  await openScoring(page, run.modelId);
  await selectJudge(page, judges[1].name);
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await consent.check();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  await openScoring(page, secondRun.modelId);
  await selectJudge(page, judges[0].name);
  await expect(dialog.getByText(original.originalName, { exact: true })).toHaveCount(0);
  await expect(dialog.getByText(secondFile.originalName, { exact: true })).toBeVisible();
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
  expect(submissions).toEqual([]);
  await consent.check();
  await submit.click();
  await expect.poll(() => submissions).toEqual([{
    id: secondRun.id, body: { judgeProviderId: provider.id, judgeModelId: judges[0].modelId, includeAttachmentContents: true },
  }]);
});

test('同一弹窗切换到另一供应商的同一个模型 ID 不会沿用附件同意', async ({ page }) => {
  await loadRuns(page, [run]);
  const dialog = await openScoring(page, run.modelId);
  const consent = dialog.getByRole('checkbox');
  const submit = dialog.getByRole('button', { name: 'Start AI Score' });
  await selectJudge(page, judges[0].name);
  await consent.check();
  await expect(submit).toBeEnabled();

  await selectJudge(page, judges[2].name);
  await expect(dialog.getByText('Recipient: Other provider / Judge C', { exact: true })).toBeVisible();
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
  expect(submissions).toEqual([]);

  await consent.check();
  await submit.click();
  await expect.poll(() => submissions).toEqual([{
    id: run.id, body: { judgeProviderId: otherProvider.id, judgeModelId: judges[0].modelId, includeAttachmentContents: true },
  }]);
});

test('PDF 和静态图片的原件可进入授权，仍需同意后才发评分请求', async ({ page }) => {
  const files = [
    { ...original, filename: 'stored.pdf', originalName: 'reference.PDF', mimeType: 'application/pdf' },
    { ...original, filename: 'stored.png', originalName: 'chart.png', mimeType: 'application/octet-stream' },
    { ...original, filename: 'stored.jpeg', originalName: 'report.jpeg', mimeType: 'image/jpeg' },
    { ...original, filename: 'stored.jpg', originalName: 'sample.JPG', mimeType: 'image/jpeg' },
    { ...original, filename: 'stored.gif', originalName: 'example.gif', mimeType: 'image/gif' },
  ];
  await loadRuns(page, [{ ...run, inputSnapshot: { ...snapshot, attachmentFiles: [original, ...files] } }]);
  const card = runCard(page, run.modelId);
  await card.getByRole('button', { name: new RegExp(run.modelId) }).click();
  await expect(card.getByRole('button', { name: 'AI Score', exact: true })).toBeEnabled();
  const dialog = await openScoring(page, run.modelId);
  for (const file of files) await expect(dialog.getByText(file.originalName, { exact: true })).toBeVisible();
  await expect(dialog.getByText(/including any embedded image or document metadata/)).toBeVisible();
  await expect(dialog.getByText(/5 MiB.*64 KiB/)).toBeVisible();
  await expect(dialog.getByText(/without replacing attachments with text/)).toBeVisible();
  await selectJudge(page, judges[0].name);
  const consent = dialog.getByRole('checkbox');
  const submit = dialog.getByRole('button', { name: 'Start AI Score' });
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
  expect(submissions).toEqual([]);
  await consent.check();
  await submit.click();
  await expect.poll(() => submissions).toEqual([{
    id: run.id, body: {
      judgeProviderId: provider.id, judgeModelId: judges[0].modelId,
      includeAttachmentContents: true, includeNativeFiles: true,
    },
  }]);
});

test('缺少指纹、简单模式、不支持格式或 MIME 冲突仍不可用 AI 评分', async ({ page }) => {
  const historical = { ...run, inputSnapshot: { ...snapshot, attachmentFiles: [{ ...original, sha256: undefined }] } };
  const simple = { ...secondRun, inputSnapshot: { ...snapshot, mode: 'simple' } };
  const binary = { ...run, id: 'binary', modelId: 'Test model C', inputSnapshot: {
    ...snapshot, attachmentFiles: [{ ...original, filename: 'stored.bmp', originalName: 'example.bmp', mimeType: 'image/bmp' }],
  } };
  const mismatched = { ...run, id: 'mismatched', modelId: 'Test model D', inputSnapshot: {
    ...snapshot, attachmentFiles: [{ ...original, filename: 'stored.png', originalName: 'example.png', mimeType: 'application/pdf' }],
  } };
  const missingMime = { ...run, id: 'missing-mime', modelId: 'Test model E', inputSnapshot: {
    ...snapshot, attachmentFiles: [{ ...original, filename: 'stored.png', originalName: 'example.png', mimeType: '' }],
  } };
  await loadRuns(page, [historical, simple, binary, mismatched, missingMime]);
  for (const target of [historical, simple, binary, mismatched, missingMime]) {
    const card = runCard(page, target.modelId);
    await card.getByRole('button', { name: new RegExp(target.modelId) }).click();
    await expect(card.getByRole('button', { name: 'AI Score', exact: true })).toBeDisabled();
    await expect(card.getByText(/Use human review instead/)).toBeVisible();
  }
  await expect(page.getByRole('button', { name: 'Blind review', exact: true })).toBeEnabled();
  expect(submissions).toEqual([]);
});

test('原运行无附件时仍按原请求评分，不读取任务现有附件', async ({ page }) => {
  await loadRuns(page, [{ ...run, inputSnapshot: { ...snapshot, attachmentFiles: null } }]);
  const dialog = await openScoring(page, run.modelId);
  await selectJudge(page, judges[0].name);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Start AI Score' }).click();
  await expect.poll(() => submissions).toEqual([{
    id: run.id, body: { judgeProviderId: provider.id, judgeModelId: judges[0].modelId },
  }]);
});
