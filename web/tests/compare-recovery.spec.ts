import { expect, test } from '@playwright/test';

const task = { id: 'comparison', title: 'Comparison fixture', criteria: [] };

function run(modelId: string, status: string, output: string, error: string | null = null) {
  return { id: modelId, taskId: task.id, modelId, status, output, error, createdAt: '2026-11-29T08:00:00Z' };
}

test('加载比较失败时可在原评审视图重试，只重新读取结果', async ({ page }) => {
  const requests: string[] = [];
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    requests.push(`${request.method()} ${path}`);
    if (path !== `/api/tasks/${task.id}/compare`) return route.fulfill({ json: [] });
    return requests.length === 1
      ? route.fulfill({ status: 503, json: { message: 'Temporarily unavailable' } })
      : route.fulfill({ json: { task, runs: [], blindReviews: [] } });
  });
  await page.goto(`/compare/${task.id}?mode=reviews`);
  await expect(page.getByText('Temporarily unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click({ timeout: 3000 });
  await expect(page.getByText('No blind reviews saved yet.')).toBeVisible();
  await expect(page).toHaveURL(/\/compare\/comparison\?mode=reviews$/);
  expect(requests).toEqual([`GET /api/tasks/${task.id}/compare`, `GET /api/tasks/${task.id}/compare`]);
});

test('每列区分部分输出、完整回答和没有输出的失败，盲评不展示诊断', async ({ page }) => {
  const reason = 'Execution stopped at <stage 2>';
  const runs = [
    run('partial-model', 'interrupted', 'First paragraph only', reason),
    run('cancelled-model', 'cancelled', 'One sentence'),
    run('failed-model', 'error', '', 'Fixture timed out'),
    run('complete-model', 'completed', 'Full response'),
  ];
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: { task, runs, blindReviews: [] } }));
  await page.goto(`/compare/${task.id}`);
  const card = (id: string) => page.locator('.compare-col').filter({ has: page.getByText(id, { exact: true }) });
  await expect(card('partial-model').getByText(reason, { exact: true })).toBeVisible();
  await expect(card('partial-model').getByText('Partial output', { exact: true })).toBeVisible();
  await expect(card('partial-model').getByText('First paragraph only')).toBeVisible();
  await expect(card('cancelled-model').getByText('Partial output', { exact: true })).toBeVisible();
  await expect(card('failed-model').getByText('Fixture timed out', { exact: true })).toBeVisible();
  await expect(card('failed-model').getByText('No output', { exact: true })).toBeVisible();
  await expect(card('failed-model').getByText('Partial output', { exact: true })).toHaveCount(0);
  await expect(card('complete-model').getByText('Full response')).toBeVisible();
  await expect(card('complete-model').getByText('Partial output', { exact: true })).toHaveCount(0);
  await page.goto(`/compare/${task.id}?mode=blind`);
  await expect(page.getByRole('heading', { name: 'Blind review', exact: true })).toBeVisible();
  await expect(page.getByText(reason, { exact: true })).toHaveCount(0);
});
