import { test, expect } from '@playwright/test';

const provider = { id: 'p', name: 'Test provider', isEnabled: true };
const task = { id: 'task', title: 'Compare two answers', prompt: 'Name a color' };
const runs = ['Red', 'Green', 'Blue'].map((output, index) => ({
  id: `run-${index}`, taskId: task.id, provider, modelId: `Model-${index}`,
  output, status: 'completed', createdAt: '2026-01-02T12:00:00Z',
  scoreNote: 'Prior judgment', score: 4, latencyMs: 321,
}));

test('没有模型缓存时可添加目标，不丢失任务草稿', async ({ page }) => {
  let providers: (typeof provider)[] = [];
  await page.route('**/api/models', route => route.fulfill({ json: [] }));
  await page.route('**/api/providers', route => route.fulfill({ json: providers }));
  await page.goto('/tasks/new');
  await page.getByPlaceholder('Evaluate math reasoning').fill('My draft');
  const setup = page.getByRole('link', { name: 'Add provider in a new tab' });
  await expect(setup).toHaveAttribute('target', '_blank');
  providers = [provider];
  await page.getByRole('button', { name: 'Refresh list' }).click();
  await page.getByPlaceholder(/e\.g\. gpt/).fill(' custom-id ');
  await page.getByRole('button', { name: '+ Add Target', exact: true }).click();
  await expect(page.locator('.chip-tag')).toHaveText(/Test provider\s*\/\s*custom-id/);
  await expect(page.getByPlaceholder('Evaluate math reasoning')).toHaveValue('My draft');
});

test('已有缓存时仍可为另一家无缓存供应商手填模型', async ({ page }) => {
  const other = { ...provider, id: 'q', name: 'Other provider' };
  await page.route('**/api/models', route => route.fulfill({ json: [{ id: 'cached', providerId: 'p', name: 'Cached', modelId: 'cached', provider }] }));
  await page.route('**/api/providers', route => route.fulfill({ json: [provider, other] }));
  await page.goto('/tasks/new');
  await page.getByText('Manual input', { exact: true }).click();
  await page.locator('.manual-input').getByRole('combobox').press('Enter');
  await page.getByRole('option', { name: other.name }).click();
  await page.getByPlaceholder(/e\.g\. gpt/).fill('other-id');
  await page.getByRole('button', { name: '+ Add Target', exact: true }).click();
  await expect(page.locator('.chip-tag')).toHaveText(/Other provider\s*\/\s*other-id/);
});

test('盲评固定 A/B 顺序，保存失败不揭晓，刷新后能回看', async ({ page }) => {
  const reviews: Record<string, unknown>[] = [];
  const submissions: Record<string, unknown>[] = [];
  await page.route('**/api/tasks/task/compare', route => route.fulfill({ json: { task, runs, blindReviews: reviews } }));
  await page.route('**/api/tasks/task/blind-reviews', async route => {
    const body = route.request().postDataJSON();
    submissions.push(body);
    if (submissions.length === 1) {
      reviews.push({ ...body, id: 'review', createdAt: '2026-02-01T12:00:00Z' });
      return route.fulfill({ status: 503, json: { message: 'Please retry' } });
    }
    return route.fulfill({ status: 201, json: reviews[0] });
  });
  await page.goto('/compare/task?mode=blind');
  await page.getByLabel('Second run', { exact: true }).selectOption('run-2');
  await page.getByRole('button', { name: 'Start blind review', exact: true }).click();
  const left = await page.getByRole('region', { name: 'Answer A' }).innerText();
  const runAId = left.includes('Red') ? 'run-0' : 'run-2';
  await expect(page.getByText(/Model-[012]|Prior judgment|321ms|Test provider/)).toHaveCount(0);
  const save = page.getByRole('button', { name: 'Save and reveal' });
  await expect(save).toBeDisabled();
  await page.getByLabel('A is better', { exact: true }).check();
  await page.getByLabel('Reason', { exact: true }).fill('  Clear and direct  ');
  await save.click();
  await expect(page.getByText('Please retry')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Answer A' })).toHaveText(left, { useInnerText: true });
  await save.click();
  await expect(page.getByText('Clear and direct', { exact: true })).toBeVisible();
  expect(reviews[0]).toMatchObject({ runAId, runBId: runAId === 'run-0' ? 'run-2' : 'run-0', verdict: 'a', reason: 'Clear and direct' });
  expect(submissions[0]?.requestId).toMatch(/^[0-9a-f]{32}$/);
  expect(submissions[1]).toEqual(submissions[0]);
  await expect(page).toHaveURL(/mode=reviews/);
  await expect(page.locator('.compare-grid')).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Clear and direct', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Saved blind reviews' })).toContainText('A is better');
});

test('缓存请求尚未完成时也可以手填，刷新供应商不必离开草稿', async ({ page }) => {
  let finish: () => void = () => {};
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await page.route('**/api/models', async route => { await pending; await route.fulfill({ json: [] }); });
  await page.route('**/api/providers', route => route.fulfill({ json: [provider] }));
  try {
    await page.goto('/tasks/new');
    await expect(page.getByPlaceholder(/e\.g\. gpt/)).toBeEnabled();
  } finally { finish(); }
  await expect(page.getByRole('button', { name: 'Refresh list' })).toBeVisible();
});

for (const [verdict, label] of [['b', 'B is better'], ['tie', 'Tie'], ['neither', 'Neither meets the requirements']] as const) {
  test(`回看盲评结论：${label}`, async ({ page }) => {
    await page.route('**/api/tasks/task/compare', route => route.fulfill({ json: { task, runs, blindReviews: [] } }));
    await page.route('**/api/tasks/task/blind-reviews', route => route.fulfill({ json: { ...route.request().postDataJSON(), id: 'saved', createdAt: runs[0]!.createdAt } }));
    await page.goto('/compare/task?mode=blind');
    await page.getByRole('button', { name: 'Start blind review' }).click();
    await page.getByLabel(label, { exact: true }).check();
    await page.getByLabel('Reason', { exact: true }).fill('Clear decision');
    const sent = page.waitForRequest(r => r.url().endsWith('/blind-reviews') && r.method() === 'POST');
    await page.getByRole('button', { name: 'Save and reveal' }).click();
    expect((await sent).postDataJSON().verdict).toBe(verdict);
    await expect(page.getByRole('region', { name: 'Saved blind reviews' })).toContainText(label);
  });
}

test('失败或没有正文的记录不能组成盲评对', async ({ page }) => {
  await page.route('**/api/tasks/task/compare', route => route.fulfill({ json: { task, runs: [runs[0], { ...runs[1], status: 'error' }, { ...runs[2], output: '   ' }], blindReviews: [] } }));
  await page.goto('/compare/task?mode=blind');
  await expect(page.getByText('Blind review needs two completed runs with non-empty answers.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start blind review' })).toHaveCount(0);
});
