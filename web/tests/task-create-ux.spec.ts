import { expect, test, type Locator, type Page } from '@playwright/test';
import type { CreateTaskInput } from '../src/types';

const provider = { id: 'ux-provider', name: 'Test gateway' };
const button = (page: Page | Locator, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const title = (page: Page) => page.getByPlaceholder('Evaluate math reasoning');
const prompt = (page: Page) => page.getByPlaceholder('The user prompt to evaluate');
const model = (page: Page) => page.getByPlaceholder(/e\.g\. gpt/);
const create = (page: Page) => button(page, 'Create Task');
const templateButton = (page: Page) => button(page, /From Template/);
const templateName = '算法实现：二分查找';
const advanced = (page: Page) => page.getByText('Advanced settings', { exact: true });

async function setup(page: Page) {
  const creates: CreateTaskInput[] = [];
  const runs: string[] = [];
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path === '/api/providers') return route.fulfill({ json: [provider] });
    if (path === '/api/tasks' && req.method() === 'POST') {
      const payload = req.postDataJSON();
      creates.push(payload);
      return route.fulfill({ status: 201, json: { ...payload, id: 'ux-created', runs: [] } });
    }
    if (path === '/api/tasks/ux-created') return route.fulfill({ json: { ...creates.at(-1), id: 'ux-created', runs: [] } });
    if (path === '/api/tasks/ux-created/run') runs.push(path);
    if (req.method() !== 'GET') return route.abort();
    return route.fulfill({ json: [] });
  });
  await page.goto('/tasks/new');
  return { creates, runs };
}

async function tabTo(page: Page, target: Locator, key: string) {
  for (let i = 0; i < 25; i++) {
    if (await target.count() && await target.evaluate(el => el === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

async function assertLinkedError(field: Locator, message: string) {
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toHaveAccessibleDescription(new RegExp(message));
}

test('UX-001: 模型 ID 回车只添加，不提前创建或启动运行', async ({ page }) => {
  const { creates, runs } = await setup(page);
  // Count synchronous form submissions too, independent of network timing.
  await page.locator('form').evaluate(form => form.addEventListener('submit', () => {
    form.dataset.submitCount = String(Number(form.dataset.submitCount || 0) + 1);
  }));
  await title(page).fill('Keyboard entry');
  await prompt(page).fill('Name a color.');
  await model(page).fill('   ');
  await model(page).press('Enter');
  await expect(page.locator('form')).not.toHaveAttribute('data-submit-count', /\d/);
  await model(page).fill('manual-model');
  await model(page).dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await expect(page.locator('.chip-model')).toHaveCount(0);
  await model(page).press('Enter');
  await expect(page.locator('.chip-model')).toHaveText(['manual-model']);
  await expect(model(page)).toHaveValue('');
  await model(page).fill('manual-model');
  await model(page).press('Enter');
  await expect(page.locator('.chip-model')).toHaveText(['manual-model']);
  for (let i = 2; i <= 8; i++) {
    await model(page).fill(`model-${i}`);
    await model(page).press('Enter');
  }
  await model(page).fill('ninth-model');
  await model(page).press('Enter');
  await expect(page.locator('.chip-model')).toHaveCount(8);
  await expect(page.getByText('ninth-model', { exact: true })).toHaveCount(0);
  // Free a slot before the explicit submit; the draft ID itself isn't a target.
  await page.locator('.chip-tag .el-tag__close').last().click();
  await expect(page.locator('form')).not.toHaveAttribute('data-submit-count', /\d/);
  expect(creates).toEqual([]);
  await create(page).click();
  await expect(page).toHaveURL(/\/tasks\/ux-created$/);
  expect(creates).toHaveLength(1);
  expect(creates[0]?.defaultTargets?.map(target => target.modelId)).toEqual(['manual-model', ...Array.from({ length: 6 }, (_, i) => `model-${i + 2}`)]);
  await model(page).fill('detail-model');
  await model(page).press('Enter');
  await expect(page.locator('.chip-model').last()).toHaveText('detail-model');
  expect(runs).toEqual([]);
});

test('UX-002: 模板确认前保留题面，取消和 Esc 不覆盖，确认只修改模板字段', async ({ page }) => {
  const { creates } = await setup(page);
  await title(page).fill('Existing draft');
  await prompt(page).fill('Two lines\nKeep my original wording.');
  await model(page).fill('retained-model');
  await button(page, '+ Add Target').click();
  const dialog = page.getByRole('dialog');
  const selectTemplate = async () => {
    await templateButton(page).click();
    await dialog.getByText(templateName, { exact: true }).click();
    await expect(dialog).toHaveAccessibleName('Replace current task content?');
    await expect(title(page)).toHaveValue('Existing draft');
    await expect(prompt(page)).toHaveValue('Two lines\nKeep my original wording.');
    await expect(button(dialog, 'Keep current content')).toBeFocused();
  };
  await selectTemplate();
  await button(dialog, 'Keep current content').click();
  await expect(dialog).toBeHidden();
  await expect(title(page)).toHaveValue('Existing draft');
  await selectTemplate();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(prompt(page)).toHaveValue('Two lines\nKeep my original wording.');
  await selectTemplate();
  await button(dialog, 'Apply template').click();
  await expect(dialog).toBeHidden();
  await expect(title(page)).toHaveValue(templateName);
  await expect(prompt(page)).toHaveValue(/二分查找函数/);
  await expect(page.locator('.chip-model')).toHaveText('retained-model');
  expect(creates).toEqual([]);
});

test('UX-004: 提交空表单时定位首个问题，修正后可以创建无目标的任务', async ({ page }) => {
  const { creates } = await setup(page);
  await create(page).click();
  await assertLinkedError(title(page), 'Title is required.');
  await title(page).fill('Keep title');
  await expect(title(page)).not.toHaveAttribute('aria-invalid', 'true');
  await prompt(page).fill(' \n ');
  await create(page).click();
  await assertLinkedError(prompt(page), 'Prompt is required.');
  await expect(title(page)).toHaveValue('Keep title');
  expect(creates).toEqual([]);
  await prompt(page).fill('Describe a color.');
  await expect(prompt(page)).not.toHaveAttribute('aria-invalid', 'true');
  await create(page).click();
  await expect(page).toHaveURL(/\/tasks\/ux-created$/);
  expect(creates).toHaveLength(1);
  expect(creates[0]).toMatchObject({ title: 'Keep title', prompt: 'Describe a color.' });
  expect(creates[0]?.defaultTargets).toBeUndefined();
});

test('UX-005: 只用键盘筛选、选模板或退出，焦点回到入口', async ({ page, browserName }) => {
  // macOS WebKit's plain Tab skips buttons with its default keyboard navigation settings.
  const tabKey = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
  const { creates } = await setup(page);
  const trigger = templateButton(page);
  await trigger.press('Enter');
  const dialog = page.getByRole('dialog');
  const coding = button(dialog, 'Coding');
  await tabTo(page, coding, tabKey);
  await page.keyboard.press('Space');
  const card = button(dialog, templateName);
  await tabTo(page, card, tabKey);
  await expect(card).toBeFocused();
  await expect(button(dialog, 'Agent：数据分析报告')).toHaveCount(0);
  await page.keyboard.press('Space');
  await expect(dialog).toBeHidden();
  await expect(title(page)).toHaveValue(templateName);
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(creates).toEqual([]);
});

test('UX-003: 默认只展开核心步骤，窄屏不横滚也不遮挡题面', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { creates } = await setup(page);
  await expect(model(page)).toBeVisible();
  await expect(page.getByPlaceholder('Optional system instructions for the model')).toBeHidden();
  await expect(model(page)).toBeInViewport({ ratio: 1 });
  await expect(create(page)).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('No models selected. You can add them later.')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await expect(prompt(page)).toBeInViewport({ ratio: 1 });
  await prompt(page).click({ trial: true });
  await create(page).click({ trial: true });
  await model(page).fill('layout-model');
  await button(page, '+ Add Target').click();
  await expect(page.getByText('Thinking effort', { exact: true })).toBeVisible();
  await expect(page.getByText('1 model selected', { exact: true })).toBeVisible();
  await advanced(page).click();
  await page.getByPlaceholder('Optional system instructions for the model').fill('Use simple words.');
  await button(page, 'Add criterion').click();
  await page.getByRole('textbox', { name: 'Criterion 1', exact: true }).fill('Concise');
  await advanced(page).click();
  await expect(page.locator('summary').getByText('System Prompt', { exact: true })).toBeVisible();
  await expect(page.getByText('1 criterion', { exact: true })).toBeVisible();
  await title(page).fill('Narrow form');
  await prompt(page).fill('Name a color.');
  await create(page).click();
  await expect(page).toHaveURL(/\/tasks\/ux-created$/);
  expect(creates[0]).toMatchObject({ systemPrompt: 'Use simple words.', criteria: [{ text: 'Concise' }] });
});
