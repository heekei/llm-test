import { expect, test } from '@playwright/test';

test('模板清单可调整；保存后在详情页修改或取消，不影响其它题目', async ({ page }) => {
  let task: Record<string, unknown> = { id: 'criteria-task', runs: [], createdAt: '2026-01-02T00:00:00Z' };
  await page.route('**/api/models', route => route.fulfill({ json: [] }));
  await page.route('**/api/providers', route => route.fulfill({ json: [] }));
  await page.route('**/api/tasks', route => {
    task = { ...task, ...route.request().postDataJSON() };
    return route.fulfill({ status: 201, json: task });
  });
  await page.route('**/api/tasks/criteria-task', route => {
    if (route.request().method() === 'PATCH') task = { ...task, ...route.request().postDataJSON() };
    return route.fulfill({ json: task });
  });
  await page.goto('/tasks/new');
  await page.getByRole('button', { name: /From Template/ }).click();
  await page.getByRole('button', { name: 'Agent：数据分析报告' }).click();
  await page.getByRole('button', { name: /From Template/ }).click();
  await page.getByRole('button', { name: '算法实现：二分查找' }).click();
  await page.getByRole('button', { name: 'Apply template', exact: true }).click();
  await page.getByText('Advanced settings', { exact: true }).click();
  const first = page.getByRole('textbox', { name: 'Criterion 1', exact: true });
  await expect(first).toHaveValue(/-1/);
  await first.fill('Returns -1 on empty input');
  await page.getByRole('button', { name: 'Create Task', exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/criteria-task/);
  expect(task.mode).toBe('simple');
  expect(task.tools).toBeUndefined();
  expect(task.maxIterations).toBeUndefined();
  const card = page.getByRole('region', { name: 'Acceptance criteria' });
  await expect(card).toContainText('Returns -1 on empty input');
  await card.getByRole('button', { name: 'Edit' }).click();
  await first.fill('Not saved');
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(card).not.toContainText('Not saved');
  await card.getByRole('button', { name: 'Edit' }).click();
  await first.fill('Handles empty input');
  await card.getByRole('button', { name: 'Save' }).click();
  await page.reload();
  await expect(card).toContainText('Handles empty input');
});

test('评审途中清单变更，重新核对只需补评新项，不丢顺序和理由', async ({ page }) => {
  const original = { kind: 'required', text: 'Old check' };
  const extra = { kind: 'quality', text: 'New check' };
  const runs = ['alpha', 'beta'].map(id => ({ id, modelId: id, output: `output-${id}`, status: 'completed' }));
  let stale = false;
  const sent: Record<string, unknown>[] = [];
  await page.route('**/api/tasks/changed/compare', route => route.fulfill({ json: {
    task: { id: 'changed', title: 'Task', prompt: 'Search', criteria: stale ? [extra, original] : [original] }, runs, blindReviews: [],
  } }));
  await page.route('**/api/tasks/changed/blind-reviews', route => {
    sent.push(route.request().postDataJSON());
    if (!stale) { stale = true; return route.fulfill({ status: 409, json: { message: 'Criteria changed' } }); }
    return route.fulfill({ status: 201, json: { ...sent[1], id: 'saved', createdAt: '2026-01-02T00:00:00Z' } });
  });
  await page.goto('/compare/changed?mode=blind');
  await page.getByRole('button', { name: 'Start blind review' }).click();
  await page.getByLabel('Answer A: Old check').selectOption('pass');
  await page.getByLabel('Answer B: Old check').selectOption('fail');
  await page.getByLabel('A is better', { exact: true }).check();
  const reason = page.getByLabel('Reason', { exact: true });
  await reason.fill('A satisfies the requirement');
  const save = page.getByRole('button', { name: 'Save and reveal' });
  await save.click();
  await page.getByRole('button', { name: 'Reload checklist' }).click();
  await expect(page.getByLabel('Answer A: Old check')).toHaveValue('pass');
  await expect(reason).toHaveValue('A satisfies the requirement');
  await expect(save).toBeDisabled();
  await page.getByLabel('Answer A: New check').selectOption('unclear');
  await page.getByLabel('Answer B: New check').selectOption('pass');
  await save.click();
  await expect(page).toHaveURL(/mode=reviews/);
  expect(sent[1]).toMatchObject({ runAId: sent[0]!.runAId, runBId: sent[0]!.runBId, requestId: sent[0]!.requestId });
});

test('A/B 各项都评完后才能提交，历史展示使用当时的标准', async ({ page }) => {
  const criterion = { kind: 'required', text: 'Handles empty input' };
  const task = { id: 'task', title: 'Search', prompt: 'Implement search', criteria: [criterion] };
  const runs = ['Alpha', 'Beta'].map((modelId, i) => ({ id: `run-${i}`, modelId, createdAt: '2026-01-02T00:00:00Z', status: 'completed', output: `Response ${i}` }));
  const blindReviews: Record<string, unknown>[] = [];
  await page.route('**/api/tasks/task/compare', route => route.fulfill({ json: { task, runs, blindReviews } }));
  await page.route('**/api/tasks/task/blind-reviews', route => {
    blindReviews.push({ ...route.request().postDataJSON(), id: 'stored', createdAt: runs[0]!.createdAt });
    return route.fulfill({ status: 201, json: blindReviews[0] });
  });
  await page.goto('/compare/task?mode=blind');
  await page.getByRole('button', { name: 'Start blind review' }).click();
  await page.getByLabel('A is better', { exact: true }).check();
  await page.getByLabel('Reason', { exact: true }).fill('Only A covers empty input');
  const save = page.getByRole('button', { name: 'Save and reveal' });
  await expect(save).toBeDisabled();
  await page.getByRole('combobox', { name: 'Answer A: Handles empty input' }).selectOption('pass');
  await expect(save).toBeDisabled();
  await page.getByRole('combobox', { name: 'Answer B: Handles empty input' }).selectOption('unclear');
  await expect(page.getByText(/Alpha|Beta/)).toHaveCount(0);
  await save.click();
  await expect(page).toHaveURL(/mode=reviews/);
  expect(blindReviews[0]?.assessment).toEqual([{ ...criterion, a: 'pass', b: 'unclear' }]);
  task.criteria = [{ kind: 'quality', text: 'Different standard' }];
  await page.reload();
  const history = page.getByRole('region', { name: 'Saved blind reviews' });
  await expect(history).toContainText('Handles empty input');
  await expect(history).toContainText('Insufficient evidence');
  await expect(history).not.toContainText('Different standard');
});
