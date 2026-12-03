import { expect, test, type Page } from '@playwright/test';

const draft = { title: 'Test draft', prompt: 'Read the attached sample.' };
const task = { ...draft, id: 'created-task', createdAt: '2026-01-02T00:00:00Z', runs: [] };
const attachment = { filename: 'fixture.txt', originalName: 'sample.txt', mimeType: 'text/plain' };
const provider = { id: 'fixture-provider', name: 'Fixture provider' };
const target = { providerId: provider.id, providerName: provider.name, modelId: 'draft-model' };

async function openDraft(page: Page) {
  await page.goto('/tasks/new');
  await page.getByPlaceholder('Evaluate math reasoning').fill(draft.title);
  await page.getByPlaceholder('The user prompt to evaluate').fill(draft.prompt);
  return page.getByRole('button', { name: 'Create Task', exact: true });
}

function selectAttachment(page: Page) {
  return page.locator('input[type="file"]').setInputFiles({
    name: attachment.originalName, mimeType: attachment.mimeType, buffer: Buffer.from('sample input'),
  });
}

test.beforeEach(async ({ page }) => {
  await page.route(/^https?:\/\/[^/]+\/api\//, route => route.abort());
  await page.route('**/api/providers', route => route.fulfill({ json: [provider] }));
  await page.route('**/api/models', route => route.fulfill({ json: [] }));
  await page.route(`**/api/tasks/${task.id}`, route => route.fulfill({ json: task }));
});

for (const submission of ['button', 'native form'] as const) {
  test(`附件上传未完成时 ${submission} 不能提交缺少附件的任务`, async ({ page }) => {
    let releaseUpload!: () => void;
    const upload = new Promise<void>(resolve => { releaseUpload = resolve; });
    await page.route('**/api/tasks/upload-attachment', async route => {
      await upload;
      return route.fulfill({ json: attachment });
    });
    const sent: Record<string, unknown>[] = [];
    await page.route('**/api/tasks', route => {
      const payload = route.request().postDataJSON();
      sent.push(payload);
      if (!payload.attachmentFiles) {
        return route.fulfill({ status: 400, json: { message: 'The attachment is missing.' } });
      }
      return route.fulfill({ status: 201, json: task });
    });

    const create = await openDraft(page);
    await selectAttachment(page);
    try {
      await expect(page.locator('button').filter({ hasText: 'Uploading...' })).toBeVisible();
      if (submission === 'button') {
        expect.soft(await create.isDisabled()).toBe(true);
        await create.evaluate((button: HTMLButtonElement) => button.click());
      } else {
        await page.locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
      }
    } finally {
      releaseUpload();
    }

    await expect(page.getByText(attachment.originalName, { exact: true })).toBeVisible();
    await create.click();
    await expect(page).toHaveURL(`/tasks/${task.id}`);
    expect(sent).toEqual([expect.objectContaining({ ...draft, attachmentFiles: [attachment] })]);
  });
}

test('首个创建请求未完成时重复提交只发送一个 POST', async ({ page }) => {
  let releaseSave!: () => void;
  const save = new Promise<void>(resolve => { releaseSave = resolve; });
  let posts = 0;
  await page.route('**/api/tasks', async route => {
    posts++;
    await save;
    return route.fulfill({ status: 201, json: task });
  });

  const create = await openDraft(page);
  await create.click();
  try {
    await expect.poll(() => posts).toBe(1);
    await expect(page.getByRole('button', { name: 'Creating...' })).toBeDisabled();
    await page.locator('form').evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
  } finally {
    releaseSave();
  }
  await expect(page).toHaveURL(`/tasks/${task.id}`);
  expect(posts).toBe(1);
});

test('创建请求未完成时不能上传新附件', async ({ page }) => {
  let releaseSave!: () => void;
  const save = new Promise<void>(resolve => { releaseSave = resolve; });
  let uploads = 0;
  await page.route('**/api/tasks', async route => {
    await save;
    return route.fulfill({ status: 201, json: task });
  });
  await page.route('**/api/tasks/upload-attachment', route => {
    uploads++;
    return route.fulfill({ json: attachment });
  });

  const create = await openDraft(page);
  await create.click();
  try {
    await expect(page.getByRole('button', { name: 'Creating...' })).toBeDisabled();
    const attach = page.locator('button').filter({ hasText: 'Attach File' });
    expect.soft(await attach.isDisabled()).toBe(true);
    // 模拟保存前已打开的文件选择器，在保存期间才返回文件。
    await selectAttachment(page);
  } finally {
    releaseSave();
  }
  await expect(page).toHaveURL(`/tasks/${task.id}`);
  expect(uploads).toBe(0);
});

for (const message of [
  'Change the title; <em>Test draft</em> is reserved.',
  ['The title is reserved.', 'Choose a more descriptive title.'],
]) {
  test(`校验失败保留草稿并允许手动重试 (${Array.isArray(message) ? 'message array' : 'message string'})`, async ({ page }) => {
    await page.route('**/api/tasks/upload-attachment', route => route.fulfill({ json: attachment }));
    const sent: Record<string, unknown>[] = [];
    await page.route('**/api/tasks', route => {
      sent.push(route.request().postDataJSON());
      return sent.length === 1
        ? route.fulfill({ status: 400, json: { statusCode: 400, error: 'Bad Request', message } })
        : route.fulfill({ status: 201, json: task });
    });

    const create = await openDraft(page);
    const title = page.getByPlaceholder('Evaluate math reasoning');
    await page.getByPlaceholder(/e\.g\. gpt/).fill(target.modelId);
    await page.getByRole('button', { name: '+ Add Target', exact: true }).click();
    await selectAttachment(page);
    const attachmentTag = page.getByText(attachment.originalName, { exact: true });
    await expect(attachmentTag).toBeVisible();

    await create.click();
    const alert = page.getByRole('alert').filter({ hasText: Array.isArray(message) ? message[0] : message });
    for (const reason of [message].flat()) await expect(alert).toContainText(reason);
    await expect(alert.locator('em')).toHaveCount(0);
    await expect(page).toHaveURL('/tasks/new');
    await expect(title).toHaveValue(draft.title);
    await expect(page.getByPlaceholder('The user prompt to evaluate')).toHaveValue(draft.prompt);
    await expect(attachmentTag).toBeVisible();
    await expect(page.getByText(target.modelId, { exact: true })).toBeVisible();
    await expect(create).toBeEnabled();
    const preserved = { ...draft, attachmentFiles: [attachment], defaultTargets: [target] };
    expect(sent).toEqual([expect.objectContaining(preserved)]);

    const correctedTitle = 'Revised title';
    await title.fill(correctedTitle);
    await create.click();
    await expect(page).toHaveURL(`/tasks/${task.id}`);
    expect(sent).toEqual([
      expect.objectContaining(preserved),
      expect.objectContaining({ ...preserved, title: correctedTitle }),
    ]);
  });
}
