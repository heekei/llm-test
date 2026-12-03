import { expect, test, type Page } from '@playwright/test';
import type { RunTarget, TaskRun } from '../src/types';

const provider = { id: 'p', name: 'Test gateway' };
const target = { providerId: provider.id, providerName: provider.name, modelId: 'manual-model' };
const task = {
  id: 'reasoning-task', title: 'Thinking effort comparison', prompt: 'Name a color.',
  temperature: 0.7, maxTokens: 4096, createdAt: '2026-01-02T12:00:00Z',
};
const effortLabel = 'Thinking effort for Test gateway / manual-model';

async function createWithTarget(page: Page) {
  await page.goto('/tasks/new');
  await page.getByPlaceholder('Evaluate math reasoning').fill(task.title);
  await page.getByPlaceholder('The user prompt to evaluate').fill(task.prompt);
  await page.getByPlaceholder(/e\.g\. gpt/).fill(target.modelId);
  await page.getByRole('button', { name: '+ Add Target', exact: true }).click();
  return page.getByRole('button', { name: 'Create Task', exact: true });
}

async function pickEffort(page: Page, label: string) {
  const control = page.getByRole('combobox', { name: effortLabel });
  await expect(control).toBeVisible();
  await control.press('Enter');
  await page.getByRole('option', { name: label, exact: true }).click();
}

test.beforeEach(async ({ page }) => {
  await page.route(/^https?:\/\/[^/]+\/api\//, route => route.abort());
  await page.route('**/api/providers', route => route.fulfill({ json: [provider] }));
  await page.route('**/api/models', route => route.fulfill({ json: [] }));
  await page.route('**/api/runs/*/ai-score-status', route => route.fulfill({ json: { processing: false } }));
});

test('普通模式保存每个模型的档位，运行时可临时改档并回看', async ({ page }) => {
  let defaultTargets: RunTarget[] = [];
  const runs: TaskRun[] = [];
  await page.route('**/api/tasks', route => {
    defaultTargets = route.request().postDataJSON().defaultTargets;
    return route.fulfill({ status: 201, json: task });
  });
  await page.route(`**/api/tasks/${task.id}`, route => route.fulfill({
    json: { ...task, mode: 'simple', defaultTargets, runs },
  }));
  await page.route(`**/api/tasks/${task.id}/run`, route => {
    const { reasoningEffort } = route.request().postDataJSON().targets[0];
    runs.push({
      id: 'configured-run', taskId: task.id, modelId: target.modelId, provider,
      status: 'completed', createdAt: task.createdAt, output: 'Blue',
      inputSnapshot: {
        version: 1, mode: 'simple', prompt: task.prompt, systemPrompt: null,
        temperature: task.temperature, maxTokens: task.maxTokens, reasoningEffort: 'high',
        targetReasoningEffort: reasoningEffort, thinkingBudgetTokens: 1024,
        dockerImage: null, maxIterations: null, agentTimeoutSec: null, tools: null, attachmentFiles: null,
      },
    });
    return route.fulfill({ contentType: 'text/event-stream', body: [
      { type: 'created', runId: 'configured-run', providerId: provider.id, modelId: target.modelId },
      { type: 'delta', runId: 'configured-run', content: 'Blue' },
      { type: 'complete', runId: 'configured-run' },
      { type: 'done' },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') });
  });
  const create = await createWithTarget(page);
  await pickEffort(page, 'High');
  await create.click();
  await expect(page).toHaveURL(`/tasks/${task.id}`);
  expect(defaultTargets).toEqual([{ ...target, reasoningEffort: 'high' }]);
  await expect(page.locator('.reasoning-select')).toHaveText('High');

  await pickEffort(page, 'Low');
  const sent = page.waitForRequest(req => req.url().endsWith(`/api/tasks/${task.id}/run`));
  await page.getByRole('button', { name: 'Run 1 Model', exact: true }).click();
  expect((await sent).postDataJSON()).toEqual({
    targets: [{ providerId: target.providerId, modelId: target.modelId, reasoningEffort: 'low' }],
  });
  await expect(page.locator('.reasoning-select')).toHaveText('High');
  await page.reload();
  await expect(page.locator('.reasoning-select')).toHaveText('High');
  await page.locator('.past-run').filter({ hasText: target.modelId }).click();
  const history = page.locator('.past-run-input');
  await history.getByText('Run input snapshot', { exact: true }).click();
  await expect(history).toContainText('Target thinking effort');
  await expect(history).toContainText('Low');
  await expect(history.getByText('Not sent', { exact: true })).toHaveCount(2);
});

test('切到 Agent 模式时不提交此前选择的普通模式档位', async ({ page }) => {
  await page.route('**/api/tasks', route => route.fulfill({ status: 201, json: task }));
  await page.route(`**/api/tasks/${task.id}`, route => route.fulfill({ json: { ...task, runs: [], mode: 'agentic' } }));
  const create = await createWithTarget(page);
  await pickEffort(page, 'Medium');
  await page.getByText('Advanced settings', { exact: true }).click();
  await page.locator('.el-switch').click();
  await expect(page.getByRole('switch')).toBeChecked();
  await expect(page.getByRole('combobox', { name: effortLabel })).toHaveCount(0);
  const sent = page.waitForRequest(req => req.url().endsWith('/api/tasks') && req.method() === 'POST');
  await create.click();
  expect((await sent).postDataJSON()).toMatchObject({ mode: 'agentic', defaultTargets: [target] });
  expect((await sent).postDataJSON().defaultTargets).toEqual([target]);
});
