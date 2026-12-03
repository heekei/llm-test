import { expect, test } from '@playwright/test';

test('达到每批 8 个目标时不能再添加，移除一个即可替换', async ({ page }) => {
  await page.route('**/api/models', route => route.fulfill({ json: [] }));
  await page.route('**/api/providers', route => route.fulfill({ json: [{ id: 'p', name: 'Local' }] }));
  await page.goto('/tasks/new');
  const field = page.getByPlaceholder(/e\.g\. gpt/);
  const add = page.getByRole('button', { name: '+ Add Target', exact: true });
  for (let i = 0; i < 8; i++) {
    await field.fill(`model-${i}`);
    await add.click();
  }
  await field.fill('replacement');
  await expect(add).toBeDisabled();
  await expect(page.getByText('Up to 8 targets per run. Remove a target to add another.')).toBeVisible();
  await page.locator('.chip-tag .el-tag__close').first().click();
  await add.click();
  await expect(page.locator('.chip-tag')).toHaveCount(8);
  await expect(page.locator('.chip-tag').last()).toContainText('replacement');
});
