import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const runner = fileURLToPath(new URL('../../server/scripts/manual-safari.cjs', import.meta.url));

test('人工验收环境预检（Chromium，不代替 Safari）', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manual-browser-test-'));
  const sentinel = join(dir, 'do-not-use.db');
  await writeFile(sentinel, 'synthetic sentinel');
  const child = spawn(process.execPath, [runner], {
    cwd: dir, env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir, DATABASE_URL: `file:${sentinel}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  let log = '', errors = '', browser;
  child.stdout.setEncoding('utf8').on('data', text => { log += text; });
  child.stderr.setEncoding('utf8').on('data', text => { errors += text; });
  try {
    await expect.poll(() => {
      if (child.exitCode !== null) throw new Error(`验收服务提前退出：${errors}`);
      return /^本机入口：(http:\/\/127\.0\.0\.1:\d+)$/m.exec(log)?.[1];
    }, { timeout: 20_000 }).toBeTruthy();
    const base = /^本机入口：(http:\/\/127\.0\.0\.1:\d+)$/m.exec(log)[1];
    browser = await chromium.launch();
    const page = await browser.newPage({ locale: 'en-US' });
    await page.route(url => url.origin !== base, route => route.abort());
    await page.goto(`${base}/tasks/new`);
    await page.getByPlaceholder('Evaluate math reasoning').fill('Mouse check');
    await page.getByPlaceholder('The user prompt to evaluate').fill('Name a color.');
    await page.getByRole('button', { name: 'Create Task', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Mouse check', exact: true })).toBeVisible();
    assert.equal((await (await fetch(`${base}/api/tasks`)).json()).length, 2);
    await page.goto(`${base}/tasks/mouse-demo`);
    await page.getByRole('button', { name: 'Compare Runs', exact: true }).click();
    await expect(page).toHaveURL(`${base}/compare/mouse-demo`);
    for (const [model, answer] of [['Amber', 'AMBER'], ['Blue', 'BLUE']]) {
      const column = page.locator('.compare-col').filter({ has: page.getByText(model, { exact: true }) });
      await expect(column.locator('.col-output')).toHaveText(answer);
    }
    await page.goto(`${base}/history`);
    const models = page.getByRole('cell', { name: /^(Amber|Blue)$/ });
    await expect(models).toHaveText(['Amber', 'Blue']);
    await page.getByRole('columnheader').getByText('Score', { exact: true }).click();
    await expect(models).toHaveText(['Blue', 'Amber']);
    assert.equal((await fetch(`${base}/api/providers/fixture/models`)).status, 403);
  } finally {
    await browser?.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT');
    await exit;
    try {
      assert.equal(await readFile(sentinel, 'utf8'), 'synthetic sentinel');
      assert.ok(!(await readdir(dir)).some(name => name.startsWith('llm-safari-manual-')));
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  assert.equal(child.exitCode, 0, errors);
  assert.match(log, /创建 POST：1 次；新增任务：1 条/);
});
