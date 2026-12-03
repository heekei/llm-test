import { expect, test } from '@playwright/test';

test('总耗时不使用历史混合口径的 latencyMs 值', async ({ page }) => {
  const task = { id: 'task', title: '计时对照', prompt: '计时', criteria: [] };
  const mk = (id: string, totalMs: number | null) => ({ id, modelId: id, taskId: task.id, task, status: 'completed', output: 'answer', totalMs, latencyMs: 77, createdAt: '2026-11-27T02:00:00Z' });
  const runs = [mk('完整起止记录', 5400), mk('缺少起点', null)];
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: route.request().url().includes('/compare') ? { task, runs, blindReviews: [] } : { items: runs, page: 1, pageSize: 25, hasNext: false } }));
  for (const url of ['/history', '/compare/task']) {
    await page.goto(url);
    await expect(page.getByText('5.4s', { exact: true })).toBeVisible();
    await expect(page.getByText('77ms', { exact: true })).toHaveCount(0);
  }
});
