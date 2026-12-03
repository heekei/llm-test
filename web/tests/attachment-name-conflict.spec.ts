import { expect, test } from '@playwright/test';

test('创建任务时同名附件在请求发出前被拦截', async ({ page }) => {
  const originalName = 'Café.txt';
  const duplicateName = 'CAFÉ.TXT';
  let uploads = 0;
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: [] }));
  await page.route('**/api/tasks/upload-attachment', route => {
    uploads++;
    return route.fulfill({ json: {
      filename: `fixture-${uploads}.txt`,
      originalName,
      mimeType: 'text/plain',
    } });
  });
  await page.goto('/tasks/new');
  const input = page.locator('input[type="file"]');
  const select = (name: string) => input.setInputFiles({
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from('fixture'),
  });
  await select(originalName);
  await expect(page.getByText(originalName, { exact: true })).toBeVisible();
  await select(duplicateName);
  await expect(page.getByText(/Rename the file before uploading/)).toBeVisible();
  expect(uploads).toBe(1);
});
