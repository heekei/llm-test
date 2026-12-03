import { expect, test } from '@playwright/test';

const createdAt = '2026-01-02T12:00:00Z';
const task = { id: 'snapshot', title: 'Saved task', prompt: 'Edited task prompt', temperature: 0.2, maxTokens: 1024, criteria: [], createdAt };
const snapshot = {
  version: 1, prompt: 'Original prompt', systemPrompt: 'Original system message', temperature: 0.75, maxTokens: 987,
  thinkingBudgetTokens: 128, reasoningEffort: 'medium', mode: 'agentic', tools: ['read_file'], maxIterations: 5,
  agentTimeoutSec: 120, dockerImage: 'task-image:v1',
  attachmentFiles: [{ filename: 'saved.txt', originalName: 'source.txt', mimeType: 'text/plain', sha256: 'a'.repeat(64) }],
};
const run = {
  id: 'first-run', taskId: task.id, modelId: 'Test model', provider: { id: 'p', name: 'Test provider' }, task,
  output: 'First answer text', inputSnapshot: snapshot, status: 'completed', createdAt,
};
const otherRun = { ...run, id: 'second-run', modelId: 'Other model', output: 'Second answer text' };
const oldRun = { ...otherRun, inputSnapshot: null };
const absent = 'The original input is unavailable for this run.';

test('普通比较逐条展示实际保存的任务请求配置，旧记录不显示当前题面', async ({ page }) => {
  await page.route('**/api/tasks/snapshot/compare', route => route.fulfill({ json: { task, runs: [run, oldRun], blindReviews: [] } }));
  await page.goto('/compare/snapshot');
  await page.getByText('Run input snapshot', { exact: true }).click();
  for (const text of [snapshot.prompt, snapshot.systemPrompt, '0.75', '987', '128', 'medium', 'read_file', '120', 'task-image:v1', 'source.txt']) {
    await expect(page.getByText(text, { exact: true })).toBeVisible();
  }
  await expect(page.getByText(/may differ from parameters actually sent to the provider/)).toBeVisible();
  await expect(page.getByText(absent, { exact: true })).toBeVisible();
  await expect(page.getByText(task.prompt, { exact: true })).toHaveCount(0);
});

test('单条输入快照不可读时仍显示原回答，不显示现在的题面', async ({ page }) => {
  const unreadable = { ...oldRun, inputSnapshotError: 'unreadable' };
  await page.route('**/api/tasks/snapshot/compare', route => route.fulfill({ json: { task, runs: [run, unreadable], blindReviews: [] } }));
  await page.goto('/compare/snapshot');
  const card = page.locator('.compare-col').filter({ hasText: unreadable.modelId });
  await expect(card).toContainText('The saved input snapshot is unreadable or uses an unsupported version.');
  await expect(card).toContainText(unreadable.output);
  await expect(card).not.toContainText(task.prompt);
});

test('全局运行历史可以查阅原始任务输入', async ({ page }) => {
  await page.route(url => url.pathname === '/api/runs' && url.searchParams.get('view') === 'history', route => route.fulfill({ json: { items: [run], page: 1, pageSize: 25, hasNext: false } }));
  await page.goto('/history');
  await page.getByRole('button', { name: 'View run input' }).click();
  const dialog = page.getByRole('dialog', { name: 'Run input snapshot' });
  await expect(dialog.getByText(snapshot.prompt, { exact: true })).toBeVisible();
  await expect(dialog.getByText(task.prompt, { exact: true })).toHaveCount(0);
});

test('任务详情不允许用当前题面给旧运行启动 AI 评分', async ({ page }) => {
  await page.route('**/api/tasks/snapshot', route => route.fulfill({ json: { ...task, runs: [run, oldRun] } }));
  await page.route('**/api/models', route => route.fulfill({ json: [] }));
  await page.route('**/api/providers', route => route.fulfill({ json: [] }));
  await page.route('**/api/runs/*/ai-score-status', route => route.fulfill({ json: { processing: false } }));
  await page.goto('/tasks/snapshot');
  await page.getByText(oldRun.modelId, { exact: true }).click();
  await expect(page.getByText(absent, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'AI Score', exact: true })).toBeDisabled();
  await expect(page.getByText('AI scoring requires the original input. Run the task again to use AI scoring.', { exact: true })).toBeVisible();
  await page.getByText(run.modelId, { exact: true }).click();
  await page.getByText('Run input snapshot', { exact: true }).click();
  await expect(page.getByText(snapshot.prompt, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'AI Score', exact: true })).toBeEnabled();
});

test('盲评用原始题面，保存前后均不把当前题面当作原题', async ({ page }) => {
  const blindReviews: unknown[] = [];
  await page.route('**/api/tasks/snapshot/compare', route => route.fulfill({ json: { task, runs: [run, otherRun], blindReviews } }));
  await page.route('**/api/tasks/snapshot/blind-reviews', route => {
    const review = { ...route.request().postDataJSON(), id: 'saved', createdAt };
    blindReviews.push(review);
    return route.fulfill({ status: 201, json: review });
  });
  await page.goto('/compare/snapshot?mode=blind');
  await page.getByRole('button', { name: 'Start blind review' }).click();
  await expect(page.getByText(snapshot.prompt, { exact: true })).toBeVisible();
  await expect(page.getByText(task.prompt, { exact: true })).toHaveCount(0);
  await expect(page.getByText(/Test provider|Test model|Other model|Original system message|task-image:v1/)).toHaveCount(0);
  await page.getByLabel('Tie', { exact: true }).check();
  await page.getByLabel('Reason', { exact: true }).fill('Same task, both answers complete');
  await page.getByRole('button', { name: 'Save and reveal' }).click();
  await expect(page).toHaveURL(/mode=reviews/);
  await page.reload();
  await page.getByText('Read both answers', { exact: true }).click();
  await expect(page.getByText(snapshot.prompt, { exact: true })).toBeVisible();
  await expect(page.getByText(task.prompt, { exact: true })).toHaveCount(0);
});

test('盲评匿名标注不同原题，并将题面与随机分配的 A/B 回答保持一致', async ({ page }) => {
  const replacement = 'A different original prompt';
  const runs = [run, { ...otherRun, inputSnapshot: { ...snapshot, prompt: replacement } }];
  await page.route('**/api/tasks/snapshot/compare', route => route.fulfill({ json: { task, runs, blindReviews: [] } }));
  await page.goto('/compare/snapshot?mode=blind');
  await page.getByRole('button', { name: 'Start blind review' }).click();
  await expect(page.getByText('These answers used different task prompts.', { exact: true })).toBeVisible();
  for (const side of ['A', 'B']) {
    const answer = page.getByRole('region', { name: `Answer ${side}`, exact: true });
    const question = page.getByRole('region', { name: `Original prompt for answer ${side}`, exact: true });
    await expect(question).toContainText((await answer.innerText()).includes(run.output) ? snapshot.prompt : replacement);
  }
  await expect(page.getByText(task.prompt, { exact: true })).toHaveCount(0);
});

for (const [label, change] of [
  ['系统提示词', { systemPrompt: 'Different system message' }],
  ['附件', { attachmentFiles: [{ filename: 'different.txt', originalName: 'Different source', mimeType: 'text/plain' }] }],
] as const) {
  test(`相同用户题面但${label}不同，盲评只匿名显示差异`, async ({ page }) => {
    const runs = [run, { ...otherRun, inputSnapshot: { ...snapshot, ...change } }];
    await page.route('**/api/tasks/snapshot/compare', route => route.fulfill({ json: { task, runs, blindReviews: [] } }));
    await page.goto('/compare/snapshot?mode=blind');
    await page.getByRole('button', { name: 'Start blind review' }).click();
    await expect(page.getByText('Other saved inputs differ. Their details are hidden in blind review.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Original user prompt for both answers' })).toBeVisible();
    await expect(page.getByText(snapshot.prompt, { exact: true })).toBeVisible();
    await expect(page.getByText(/Test provider|Test model|Other model|system message|Different source|source\.txt/i)).toHaveCount(0);
  });
}

test('后台裁判失败后显示明确错误并可重新评分', async ({ page }) => {
  const judge = { id: 'judge', providerId: run.provider.id, modelId: 'judge-model', name: 'Local judge', provider: run.provider };
  const message = 'Judge response was incomplete. No score was saved.';
  let submitted = false;
  await page.route('**/api/tasks/snapshot', route => route.fulfill({
    json: { ...task, runs: [{ ...run, inputSnapshot: { ...snapshot, attachmentFiles: null } }] },
  }));
  await page.route('**/api/models', route => route.fulfill({ json: [judge] }));
  await page.route('**/api/providers', route => route.fulfill({ json: [run.provider] }));
  await page.route('**/api/runs/first-run/ai-score-status', route => route.fulfill({ json: { processing: false, ...(submitted ? { error: message } : {}) } }));
  await page.route('**/api/runs/first-run/ai-score', route => {
    submitted = true;
    return route.fulfill({ json: { processing: true } });
  });
  await page.goto('/tasks/snapshot');
  await page.getByText(run.modelId, { exact: true }).click();
  const score = page.getByRole('button', { name: 'AI Score', exact: true });
  await score.click();
  const dialog = page.getByRole('dialog', { name: 'AI Score' });
  await dialog.getByRole('combobox').press('Enter');
  await page.getByRole('option', { name: judge.name }).click();
  await dialog.getByRole('button', { name: 'Start AI Score', exact: true }).click();
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  await expect(score).toBeEnabled();
});

test('一侧缺少原题的旧记录仍可做手动盲评', async ({ page }) => {
  await page.route('**/api/tasks/snapshot/compare', route => route.fulfill({ json: { task, runs: [run, oldRun], blindReviews: [] } }));
  await page.goto('/compare/snapshot?mode=blind');
  await page.getByRole('button', { name: 'Start blind review' }).click();
  await expect(page.getByText('The original prompts cannot be confirmed for both answers.', { exact: true })).toBeVisible();
  await expect(page.getByText(absent, { exact: true })).toBeVisible();
  await expect(page.getByText(snapshot.prompt, { exact: true })).toBeVisible();
  await expect(page.getByText(task.prompt, { exact: true })).toHaveCount(0);
  await page.getByLabel('Tie', { exact: true }).check();
  await page.getByLabel('Reason', { exact: true }).fill('Old record still supports manual review');
  await expect(page.getByRole('button', { name: 'Save and reveal' })).toBeEnabled();
});
