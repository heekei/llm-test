import { expect, test, type Page } from '@playwright/test';

const runs = [
  { id: 'run-1', taskId: 'task-1', modelId: 'model-1', task: { title: 'Zeta task' }, status: 'completed', score: 2, createdAt: '2026-11-27T09:00:00+04:00' },
  { id: 'run-2', taskId: 'task-2', modelId: 'model-2', task: { title: 'alpha task' }, status: 'completed', score: 4, createdAt: '2026-11-27T08:00:00Z' },
  { id: 'run-3', taskId: 'task-3', modelId: 'model-3', task: { title: 'Middle task' }, status: 'error', score: null, createdAt: '2026-11-27T06:00:00Z' },
].map(run => ({ ...run, task: { ...run.task, id: run.taskId }, provider: { id: 'local', name: 'Synthetic provider' }, totalMs: 1200 }));

const modelCells = (page: Page) => page.getByRole('cell', { name: /^model-\d$/ });
const header = (page: Page, name: string) => page.getByRole('columnheader').getByText(name, { exact: true });
const apiOrder = runs.map(run => run.modelId);

test.beforeEach(async ({ page }) => {
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const url = new URL(route.request().url());
    const q = url.searchParams;
    if (url.pathname !== '/api/runs' || q.get('view') !== 'history' || q.get('page') !== '1' || route.request().method() !== 'GET') return route.abort();
    const sort = q.get('sort') ?? '';
    const orders: Record<string, number[]> = { '': [0, 1, 2], task: [1, 2, 0], score: [2, 0, 1], created: [0, 2, 1] };
    const order = orders[sort.replace(/^-/, '')];
    if (!order) return route.abort();
    const items = (sort.startsWith('-') ? order.toReversed() : order).map(i => runs[i]!).filter(r => !q.get('status') || r.status === q.get('status'));
    return route.fulfill({ json: { items, page: 1, pageSize: 25, hasNext: false } });
  });
  await page.goto('/history');
  await expect(modelCells(page)).toHaveText(apiOrder);
});

for (const [column, ascending] of [
  ['Task', ['model-2', 'model-3', 'model-1']],
  ['Score', ['model-3', 'model-1', 'model-2']],
  ['Created', ['model-1', 'model-3', 'model-2']],
] as const) {
  test(`${column} reorders rows in both directions`, async ({ page }) => {
    await header(page, column).click();
    await expect(modelCells(page)).toHaveText([...ascending]);
    await header(page, column).click();
    await expect(modelCells(page)).toHaveText([...ascending].reverse());
    await header(page, column).click();
    await expect(modelCells(page)).toHaveText(apiOrder);
  });
}

test('unscored runs display a dash, not a zero', async ({ page }) => {
  const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'model-3', exact: true }) });
  await expect(row.getByRole('cell', { name: '-', exact: true })).toBeVisible();
});

test('status filtering and sorting compose', async ({ page }) => {
  async function filterBy(status: string) {
    await page.getByRole('combobox').press('Enter');
    await page.getByRole('option', { name: status, exact: true }).click();
  }

  await filterBy('Completed');
  await expect(modelCells(page)).toHaveText(['model-1', 'model-2']);
  await header(page, 'Task').click();
  await expect(modelCells(page)).toHaveText(['model-2', 'model-1']);
  await filterBy('Error');
  await expect(modelCells(page)).toHaveText(['model-3']);
  await filterBy('Completed');
  await expect(modelCells(page)).toHaveText(['model-2', 'model-1']);
  await header(page, 'Task').click();
  await expect(modelCells(page)).toHaveText(['model-1', 'model-2']);

  await filterBy('Pending');
  await expect(modelCells(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear Filter', exact: true }).click();
  await expect(modelCells(page)).toHaveText(['model-1', 'model-3', 'model-2']);
});
