import { test, expect } from '@playwright/test';

const rows = Array.from({ length: 27 }, (_, i) => ({
  id: `run-${i}`, taskId: 'task', task: { id: 'task', title: 'History fixture' }, modelId: `model-${i}`,
  status: 'completed', createdAt: '2026-11-29T09:00:00Z', totalMs: 1000,
}));
const page1 = { items: rows.slice(0, 25), page: 1, pageSize: 25, hasNext: true };
const page2 = { items: rows.slice(25), page: 2, pageSize: 25, hasNext: false };

test('只取当前页，翻页失败可重读同一页；筛选和排序从第一页重新开始', async ({ page }) => {
  const requests: string[][] = [];
  let rejectNext = true;
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const u = new URL(route.request().url());
    const q = u.searchParams;
    if (u.pathname !== '/api/runs' || route.request().method() !== 'GET' || q.get('view') !== 'history') return route.abort();
    const n = q.get('page') ?? '', sort = q.get('sort') ?? '', status = q.get('status') ?? '';
    requests.push([n, sort, status]);
    if (n === '2' && rejectNext) { rejectNext = false; return route.fulfill({ status: 503, json: { message: 'Page temporarily unavailable' } }); }
    return route.fulfill({ json: n === '2' ? page2 : status || sort ? { ...page1, items: [rows[26]], hasNext: false } : page1 });
  });
  const cell = (n: number) => page.getByRole('cell', { name: `model-${n}`, exact: true });
  const next = page.getByRole('button', { name: 'Next page', exact: true });
  await page.goto('/history');
  await expect(cell(24)).toBeVisible(); await expect(cell(25)).toHaveCount(0);
  expect(requests).toEqual([['1', '', '']]);
  await next.click();
  await expect(page.getByText('Page temporarily unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(cell(25)).toBeVisible(); await expect(next).toBeDisabled();
  await page.getByRole('button', { name: 'Previous page', exact: true }).click();
  await expect(cell(24)).toBeVisible();
  await next.click(); await expect(cell(26)).toBeVisible();
  await page.getByRole('columnheader').getByText('Total time', { exact: true }).click();
  await expect(cell(25)).toHaveCount(0); await expect(cell(26)).toBeVisible();
  await page.getByRole('combobox').press('Enter');
  await page.getByRole('option', { name: 'Completed', exact: true }).click();
  await expect.poll(() => requests.at(-1)).toEqual(['1', 'duration', 'completed']);
  expect(requests).toEqual([['1','',''],['2','',''],['2','',''],['1','',''],['2','',''],['1','duration',''],['1','duration','completed']]);
});

test('键盘排序后焦点保留在原表头，可连续切换方向', async ({ page }) => {
  const sort = page.getByRole('button', { name: 'Sort by Task', exact: true });
  const calls: string[] = [];
  await page.route(url => url.pathname === '/api/runs', route => {
    const key = new URL(route.request().url()).searchParams.get('sort') ?? '';
    calls.push(key);
    const items = key === 'task' ? [rows[1]] : [rows[0]];
    return route.fulfill({ json: { ...page1, items, hasNext: false } });
  });
  await page.goto('/history');
  await sort.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('cell', { name: 'model-1', exact: true })).toBeVisible();
  await expect(sort).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('cell', { name: 'model-0', exact: true })).toBeVisible();
  expect(calls).toEqual(['', 'task', '-task']);
});

test('下一页一直读取失败时可以直接退回上一页', async ({ page }) => {
  const reads: string[] = [];
  await page.route(url => url.pathname === '/api/runs', route => {
    const n = new URL(route.request().url()).searchParams.get('page')!;
    reads.push(n);
    return n === '2'
      ? route.fulfill({ status: 503, json: { message: 'Page unavailable' } })
      : route.fulfill({ json: page1 });
  });
  await page.goto('/history');
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByText('Page unavailable', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next page' })).toBeDisabled();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.getByRole('cell', { name: 'model-0', exact: true })).toBeVisible();
  expect(reads).toEqual(['1', '2', '1']);
});

test('最后一页被删除后仍可回到上一页，不误报没有历史', async ({ page }) => {
  await page.route(url => url.pathname === '/api/runs', route => {
    const second = new URL(route.request().url()).searchParams.get('page') === '2';
    return route.fulfill({ json: second ? { ...page2, items: [] } : page1 });
  });
  await page.goto('/history');
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByText('This page no longer has any runs.')).toBeVisible();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.getByRole('cell', { name: 'model-0', exact: true })).toBeVisible();
});

test('筛选变更后迟到的翻页响应不会覆盖新结果', async ({ page }) => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const q = new URL(route.request().url()).searchParams;
    if (q.get('page') === '2') { await hold; await route.fulfill({ json: page2 }).catch(() => {}); return; }
    return route.fulfill({ json: q.get('status') === 'pending' ? { ...page1, items: [], hasNext: false } : page1 });
  });
  try {
    await page.goto('/history');
    const sent = page.waitForRequest(req => new URL(req.url()).searchParams.get('page') === '2');
    await page.getByRole('button', { name: 'Next page' }).click(); await sent;
    await page.getByRole('combobox').press('Enter');
    await page.getByRole('option', { name: 'Pending', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Clear Filter' })).toBeVisible();
  } finally { release(); }
  await expect(page.getByRole('cell', { name: 'model-25', exact: true })).toHaveCount(0);
});
