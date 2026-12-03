import { expect, test, type Page, type Route } from '@playwright/test';

const title = 'Synthetic recoverable task';
const prompt = 'Private draft text that must stay out of browser storage';
const requestId = /^[a-f0-9]{32}$/;

async function draft(page: Page) {
  await page.goto('/tasks/new');
  await page.getByPlaceholder('Evaluate math reasoning').fill(title);
  await page.getByPlaceholder('The user prompt to evaluate').fill(prompt);
  return page.getByRole('button', { name: 'Create Task', exact: true });
}

function openCreated(page: Page) {
  return page.getByRole('button', { name: 'Open created task', exact: true })
    .or(page.getByRole('link', { name: 'Open created task', exact: true }));
}

function saved(id: string) {
  return { id, title, prompt, runs: [], criteria: [], createdAt: '2026-11-29T09:00:00Z' };
}

type Handlers = {
  create: (route: Route, input: { requestId: string; title: string; prompt: string }) => Promise<void>;
  find: (route: Route, id: string) => Promise<void>;
};

async function intercept(page: Page, handlers: Handlers) {
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const { pathname } = new URL(route.request().url());
    const method = route.request().method();
    if (pathname === '/api/tasks' && method === 'POST') return handlers.create(route, route.request().postDataJSON());
    const match = /^\/api\/tasks\/([a-f0-9]{32})$/.exec(pathname);
    if (match && method === 'GET') return handlers.find(route, match[1]!);
    if (method !== 'GET') throw new Error(`Unexpected write: ${method} ${pathname}`);
    return route.fulfill({ json: [] });
  });
}

async function sessionValues(page: Page) {
  return page.evaluate(() => Object.values(sessionStorage) as string[]);
}

test('已创建但响应丢失，只读找回同一任务，不再次创建', async ({ page }) => {
  const posted: string[] = [];
  const queried: string[] = [];
  await intercept(page, {
    async create(route, input) {
      posted.push(input.requestId);
      await route.abort('connectionreset');
    },
    async find(route, id) {
      queried.push(id);
      await route.fulfill({ json: saved(id) });
    },
  });
  await (await draft(page)).click();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted).toEqual([expect.stringMatching(requestId)]);
  await expect(openCreated(page)).toBeVisible();
  expect(queried).toEqual(posted);
  await expect(page.getByPlaceholder('The user prompt to evaluate')).toHaveValue(prompt);
  await openCreated(page).click();
  await expect(page).toHaveURL(`/tasks/${posted[0]}`);
  expect(await sessionValues(page)).not.toContain(posted[0]);
  expect(posted).toHaveLength(1);
});

test('确认响应到达前刷新：标签页只存随机编号，刷新后只查不提交', async ({ page }) => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const posted: string[] = [];
  await intercept(page, {
    async create(route, input) {
      posted.push(input.requestId);
      await hold;
      await route.fulfill({ status: 201, json: saved(input.requestId) }).catch(() => {});
    },
    async find(route, id) {
      await route.fulfill({ json: saved(id) });
    },
  });
  try {
    await (await draft(page)).click();
    await expect.poll(() => posted.length).toBe(1);
    expect(posted).toEqual([expect.stringMatching(requestId)]);
    expect(await sessionValues(page)).toEqual([posted[0]]);
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(prompt);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(openCreated(page)).toBeVisible();
    await openCreated(page).click();
    await expect(page).toHaveURL(`/tasks/${posted[0]}`);
    expect(posted).toHaveLength(1);
  } finally {
    release();
  }
});

test('查询故障不冒充未创建；查不到时手动重试沿用编号，遇到迟到提交不覆盖原任务', async ({ page }) => {
  const writes: { requestId: string; title: string }[] = [];
  let reads = 0;
  await intercept(page, {
    async create(route, input) {
      writes.push({ requestId: input.requestId, title: input.title });
      if (writes.length === 1) await route.abort('connectionreset');
      else await route.fulfill({ status: 409, json: { message: 'Task already exists.' } });
    },
    async find(route, id) {
      reads++;
      if (reads === 1) await route.fulfill({ status: 503, json: { message: 'Read temporarily unavailable.' } });
      else if (reads === 2) await route.fulfill({ status: 404, json: { message: 'Not found.' } });
      else await route.fulfill({ json: saved(id) });
    },
  });
  const create = await draft(page);
  await create.click();
  await expect.poll(() => reads).toBe(1);
  await expect(openCreated(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Check creation status', exact: true }).click();
  await expect.poll(() => reads).toBe(2);
  await expect(create).toBeEnabled();
  expect(writes).toHaveLength(1);
  await page.getByPlaceholder('Evaluate math reasoning').fill('Changed locally');
  await create.click();
  await expect(openCreated(page)).toBeVisible();
  expect(writes).toEqual([{ requestId: expect.stringMatching(requestId), title }, { requestId: writes[0]!.requestId, title: 'Changed locally' }]);
  await expect(page.getByPlaceholder('Evaluate math reasoning')).toHaveValue('Changed locally');
});

test('能查到别的 ID 不算确认，复查成功前不能再创建', async ({ page }) => {
  const posted: string[] = [];
  let reads = 0;
  await intercept(page, {
    async create(route, input) {
      posted.push(input.requestId);
      await route.abort('connectionreset');
    },
    async find(route, id) {
      await route.fulfill({ json: saved(++reads === 1 ? 'a-different-task' : id) });
    },
  });
  const create = await draft(page);
  await create.click();
  await expect.poll(() => reads).toBe(1);
  await expect(create).toBeDisabled();
  await expect(openCreated(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Check creation status', exact: true }).click();
  await expect(openCreated(page)).toBeVisible();
  expect(posted).toEqual([expect.stringMatching(requestId)]);
});

test('手工重提的校验失败不能抹掉更早的未确认请求', async ({ page }) => {
  const posted: string[] = [];
  let reads = 0;
  await intercept(page, {
    async create(route, input) {
      posted.push(input.requestId);
      if (posted.length === 1) await route.abort('connectionreset');
      else await route.fulfill({ status: 400, json: { message: 'Rejected corrected title' } });
    },
    async find(route, id) {
      if (++reads === 1) await route.fulfill({ status: 404, json: { message: 'Missing' } });
      else await route.fulfill({ json: saved(id) });
    },
  });
  const create = await draft(page);
  await create.click();
  await expect.poll(() => reads).toBe(1);
  await expect(create).toBeEnabled();
  await page.getByPlaceholder('Evaluate math reasoning').fill('Different title');
  await create.click();
  await expect(page.getByText('Rejected corrected title', { exact: true })).toBeVisible();
  expect(posted).toEqual([expect.stringMatching(requestId), posted[0]]);
  expect(await sessionValues(page)).toEqual([posted[0]]);
  await page.reload();
  await expect(openCreated(page)).toBeVisible();
  expect(posted).toHaveLength(2);
});

test('放弃旧编号须确认且本身不创建任务', async ({ page }) => {
  const posted: string[] = [];
  await intercept(page, {
    async create(route, input) {
      posted.push(input.requestId);
      if (posted.length === 1) await route.abort('connectionreset');
      else await route.fulfill({ status: 201, json: saved(input.requestId) });
    },
    async find(route, id) {
      await route.fulfill({ json: saved(id) });
    },
  });
  const create = await draft(page);
  await create.click();
  await expect(openCreated(page)).toBeVisible();
  const newId = page.getByRole('button', { name: 'Use a new request ID', exact: true });
  await newId.click();
  const confirm = page.getByRole('dialog');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toBeHidden();
  expect(await sessionValues(page)).toEqual([posted[0]]);
  await newId.click();
  await confirm.getByRole('button', { name: 'Use a new request ID', exact: true }).click();
  await expect(openCreated(page)).toHaveCount(0);
  expect(await sessionValues(page)).toEqual([]);
  expect(posted).toHaveLength(1);
  await create.click();
  await expect(page).toHaveURL(/\/tasks\/[a-f0-9]{32}$/);
  expect(posted).toEqual([expect.stringMatching(requestId), expect.stringMatching(requestId)]);
  expect(posted[1]).not.toBe(posted[0]);
});

test('浏览器拒绝会话存储时仍可在当前页通过同一编号恢复', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Storage is disabled', 'SecurityError'); } });
  });
  const posted: string[] = [];
  await intercept(page, {
    async create(route, input) {
      posted.push(input.requestId);
      await route.abort('connectionreset');
    },
    async find(route, id) {
      await route.fulfill({ json: saved(id) });
    },
  });
  await (await draft(page)).click();
  await expect(openCreated(page)).toBeVisible();
  expect(posted).toEqual([expect.stringMatching(requestId)]);
});
