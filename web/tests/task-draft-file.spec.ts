import { expect, test, type Page } from '@playwright/test';

const titleBox = (page: Page) => page.getByPlaceholder('Evaluate math reasoning');
const promptBox = (page: Page) => page.getByPlaceholder('The user prompt to evaluate');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const create = (page: Page) => button(page, 'Create Task');
const advanced = (page: Page) => page.getByText('Advanced settings', { exact: true });
const synthetic = {
  format: 'llm-test/task-draft', version: 1,
  title: 'Unfinished draft', description: 'Resume later', systemPrompt: 'Synthetic system prompt',
  prompt: 'First line\nSecond line', temperature: 0.5, maxTokens: 1234,
  criteria: [{ kind: 'quality', text: 'Clear explanation' }],
  targets: [{ providerId: 'test-provider', providerName: 'Local fixture', modelId: 'draft-model' }],
  attachmentNames: [],
};

async function setup(page: Page) {
  const writes: { path: string; body?: any }[] = [];
  let uploads = 0;
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.method() === 'POST' && path === '/api/tasks/upload-attachment') {
      writes.push({ path }); uploads++;
      return route.fulfill({ json: { filename: `server-only-${uploads}.txt`, originalName: 'sample.txt', mimeType: 'text/plain', path: '/private/fixture/upload', size: 25 } });
    }
    if (req.method() === 'POST' && path === '/api/tasks') {
      const body = req.postDataJSON(); writes.push({ path, body });
      return route.fulfill({ status: 201, json: { ...body, id: body.requestId, runs: [] } });
    }
    if (req.method() !== 'GET') throw new Error(`Unexpected write: ${path}`);
    if (path === '/api/providers') return route.fulfill({ json: [{ id: 'test-provider', name: 'Local fixture' }] });
    if (/^\/api\/tasks\/[a-f0-9]{32}$/.test(path)) {
      const body = writes.findLast(w => w.body)?.body;
      return body ? route.fulfill({ json: { ...body, id: body.requestId, runs: [] } }) : route.fulfill({ status: 404, json: { message: 'missing fixture' } });
    }
    return route.fulfill({ json: [] });
  });
  await page.goto('/tasks/new');
  return writes;
}

async function chooseDraft(page: Page, content: Buffer) {
  const load = button(page, 'Load draft file');
  await expect(load).toBeVisible();
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), load.click()]);
  await picker.setFiles({ name: 'fixture.json', mimeType: 'application/json', buffer: content });
}

async function exportDraft(page: Page) {
  const save = button(page, 'Save draft file');
  await expect(save).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), save.click()]);
  const stream = await download.createReadStream();
  if (!stream) throw new Error('No draft download');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function uploadSample(page: Page) {
  await page.locator('input[type="file"]').setInputFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic original bytes') });
  await expect(page.locator('.attachment-list .el-tag').filter({ hasText: 'sample.txt' })).toBeVisible();
}

async function denyBrowserStorage(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { value: undefined });
    Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Storage disabled', 'SecurityError'); } });
  });
}

test('禁用存储不妨碍进入创建页和切换当前语言', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await denyBrowserStorage(page);
  await setup(page);
  await button(page, '中文').click({ timeout: 3000 });
  await expect(page.getByRole('heading', { name: '创建任务', exact: true })).toBeVisible();
  await button(page, 'English').click();
  await expect(titleBox(page)).toBeVisible();
  expect(errors).toEqual([]);
});

test('完全禁用浏览器存储时仍能导出未提交的表单，刷新后从本地文件恢复', async ({ page }) => {
  await denyBrowserStorage(page);
  const writes = await setup(page);
  await expect(titleBox(page)).toBeVisible();
  await titleBox(page).fill(synthetic.title);
  await promptBox(page).fill(synthetic.prompt);
  await advanced(page).click();
  await page.getByPlaceholder('Optional system instructions for the model').fill(synthetic.systemPrompt);
  await button(page, 'Add criterion').click();
  await page.getByRole('textbox', { name: 'Criterion 1', exact: true }).fill('Check this later');
  await page.getByPlaceholder(/e\.g\. gpt/).fill('draft-model');
  await button(page, '+ Add Target').click();
  const bytes = await exportDraft(page);
  expect(JSON.parse(bytes.toString())).toMatchObject({ title: synthetic.title, prompt: synthetic.prompt, systemPrompt: synthetic.systemPrompt, targets: synthetic.targets });
  await page.reload();
  await expect(titleBox(page)).toHaveValue('');
  await chooseDraft(page, bytes);
  await button(page, 'Restore draft').click();
  await expect(titleBox(page)).toHaveValue(synthetic.title);
  await expect(promptBox(page)).toHaveValue(synthetic.prompt);
  await expect(page.locator('summary').getByText('1 criterion', { exact: true })).toBeVisible();
  await advanced(page).click();
  await expect(page.getByRole('textbox', { name: 'Criterion 1', exact: true })).toHaveValue('Check this later');
  await expect(page.getByText('draft-model', { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

test('上传进行中不会下载一份漏掉该附件提醒的草稿', async ({ page }) => {
  await setup(page);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  await page.route('**/api/tasks/upload-attachment', async route => {
    await gate;
    return route.fulfill({ json: { filename: 'staged.txt', originalName: 'slow.txt', mimeType: 'text/plain' } });
  });
  try {
    await page.locator('input[type="file"]').setInputFiles({ name: 'slow.txt', mimeType: 'text/plain', buffer: Buffer.from('sample') });
    await expect(page.locator('button').filter({ hasText: 'Uploading...' })).toBeVisible();
    await expect(button(page, 'Save draft file')).toBeDisabled({ timeout: 1500 });
  } finally { finish(); }
  await expect(page.getByText('slow.txt', { exact: true })).toBeVisible();
  const file = JSON.parse((await exportDraft(page)).toString());
  expect(file.attachmentNames).toEqual(['slow.txt']);
});

test('附件只带显示名；重新选择前不能创建，也不复用旧上传引用', async ({ page }) => {
  const writes = await setup(page);
  await titleBox(page).fill('Attachment handoff');
  await promptBox(page).fill('Use the sample');
  await uploadSample(page);
  const bytes = await exportDraft(page);
  expect(JSON.parse(bytes.toString()).attachmentNames).toEqual(['sample.txt']);
  for (const privateValue of ['server-only-1.txt', '/private/fixture', 'synthetic original bytes', 'requestId']) expect(bytes.toString()).not.toContain(privateValue);
  await page.reload();
  await chooseDraft(page, bytes);
  await button(page, 'Restore draft').click();
  await expect(create(page)).toBeDisabled();
  await page.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
  expect(writes).toHaveLength(1);
  await uploadSample(page);
  await expect(create(page)).toBeEnabled();
  await create(page).click();
  await expect(page).toHaveURL(/\/tasks\/[a-f0-9]{32}$/);
  expect(writes.map(w => w.path)).toEqual(['/api/tasks/upload-attachment', '/api/tasks/upload-attachment', '/api/tasks']);
  expect(writes[2]!.body.attachmentFiles).toEqual([{ originalName: 'sample.txt', filename: 'server-only-2.txt', mimeType: 'text/plain' }]);
});

test('导入模型目标只信任本地配置的接收方，跨实例不存在的目标不启用', async ({ page }) => {
  const writes = await setup(page);
  await expect(page.getByText('Local fixture', { exact: true }).first()).toBeVisible();
  await chooseDraft(page, Buffer.from(JSON.stringify({ ...synthetic, targets: [
    { ...synthetic.targets[0], providerName: 'Wrong label from file' },
    { providerId: 'missing-provider', providerName: 'Unavailable', modelId: 'unknown-model' },
  ] })));
  await button(page, 'Restore draft').click();
  await expect(page.locator('.chip-provider')).toHaveText(['Local fixture']);
  await expect(page.locator('.chip-model')).toHaveText(['draft-model']);
  expect(writes).toEqual([]);
  await create(page).click();
  await expect(page).toHaveURL(/\/tasks\/[a-f0-9]{32}$/);
  expect(writes[0]!.body.defaultTargets).toEqual(synthetic.targets);
});

test('导入不会继承旧 Agent 配置，附件提醒可以逐项明确移除', async ({ page }) => {
  const writes = await setup(page);
  await advanced(page).click();
  await page.locator('.el-switch').click();
  await page.getByText('Read File', { exact: true }).click();
  const image = page.getByPlaceholder('agent-sandbox:latest (leave blank for default)');
  await image.fill('synthetic-old-image');
  await chooseDraft(page, Buffer.from(JSON.stringify({ ...synthetic, attachmentNames: ['review-notes.txt'] })));
  await button(page, 'Restore draft').click();
  await expect(page.getByRole('switch')).not.toBeChecked();
  await expect(create(page)).toBeDisabled();
  await page.getByRole('button', { name: /Remove reminder/ }).click();
  await expect(create(page)).toBeEnabled();
  expect(writes).toEqual([]);
  await create(page).click();
  await expect(page).toHaveURL(/\/tasks\/[a-f0-9]{32}$/);
  expect(writes[0]!.body).toMatchObject({ mode: 'simple', temperature: 0.5, maxTokens: 1234 });
  for (const key of ['dockerImage', 'tools', 'attachmentFiles']) expect(writes[0]!.body).not.toHaveProperty(key);
});

test('待核实的创建可以备份当前草稿，但载入其它草稿不能抢占旧编号', async ({ page }) => {
  const pending = 'cf'.repeat(16);
  await page.addInitScript(id => sessionStorage.setItem('llm-test:pending-task-create', id), pending);
  const writes = await setup(page);
  await expect(button(page, 'Check creation status')).toBeVisible();
  await expect(button(page, 'Load draft file')).toBeDisabled();
  await titleBox(page).fill('Backup while pending');
  const raw = await exportDraft(page);
  expect(JSON.parse(raw.toString()).title).toBe('Backup while pending');
  expect(raw.toString()).not.toContain(pending);
  expect(await page.evaluate(() => Object.values(sessionStorage))).toContain(pending);
  expect(writes).toEqual([]);
});

test('取消替换保留原草稿；验证失败也不部分覆盖或触发网络写入', async ({ page }) => {
  const writes = await setup(page);
  await titleBox(page).fill('Keep this work');
  await promptBox(page).fill('Unsaved input');
  await chooseDraft(page, Buffer.from(JSON.stringify(synthetic)));
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(titleBox(page)).toHaveValue('Keep this work');
  await chooseDraft(page, Buffer.from(JSON.stringify({ ...synthetic, requestId: 'ab'.repeat(16) })));
  await expect(page.getByText(/invalid draft|not a valid.*draft|cannot.*draft|could not (read|load).*draft/i).first()).toBeVisible();
  await expect(button(page, 'Restore draft')).toHaveCount(0);
  await expect(titleBox(page)).toHaveValue('Keep this work');
  await expect(promptBox(page)).toHaveValue('Unsaved input');
  expect(writes).toEqual([]);
});
