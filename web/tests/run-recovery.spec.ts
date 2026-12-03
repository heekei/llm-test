import { expect, test, type Page } from '@playwright/test';

const provider = { id: 'p', name: 'Test provider' };
const target = { providerId: provider.id, providerName: provider.name, modelId: 'Test model' };
const task = {
  id: 'recovery', title: 'Run recovery', prompt: 'Test task', temperature: 0.2, maxTokens: 32,
  createdAt: '2026-01-02T12:00:00Z', defaultTargets: [target],
};
const run = {
  id: 'run-1', taskId: task.id, providerId: target.providerId, modelId: target.modelId, provider,
  createdAt: task.createdAt, status: 'running', output: null as string | null, error: null as string | null,
};
const created = { type: 'created', runId: run.id, ...target };
const delta = { type: 'delta', runId: run.id, content: 'Partial response' };
const streamBody = (...events: object[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');

let currentRun: typeof run | null;
let starts: number;
let probes: number;

test.beforeEach(async ({ page }) => {
  currentRun = null;
  starts = 0;
  probes = 0;
  await page.route(/^https?:\/\/[^/]+\/api\//, route => route.abort());
  await page.route('**/api/models', route => route.fulfill({ json: [] }));
  await page.route('**/api/providers', route => route.fulfill({ json: [] }));
  await page.route('**/api/runs/*/ai-score-status', route => route.fulfill({ json: { processing: false } }));
  await page.route('**/api/tasks/recovery', route => route.fulfill({ json: { ...task, runs: currentRun ? [currentRun] : [] } }));
  await page.route('**/api/runs/run-1', route => {
    probes++;
    return route.fulfill({ json: currentRun });
  });
  await page.route('**/api/tasks/recovery/run', route => {
    starts++;
    currentRun = { ...run };
    return route.fulfill({ contentType: 'text/event-stream', body: streamBody(created, delta) });
  });
});

test('流断开不把部分答案标为成功，并在服务端完成后恢复最终答案', async ({ page }) => {
  await page.goto('/tasks/recovery');
  const refresh = page.waitForResponse(response => response.url().endsWith('/api/tasks/recovery') && starts === 1);
  await page.getByRole('button', { name: 'Run 1 Model', exact: true }).click();
  await refresh;
  const output = page.locator('.streaming-output');
  await expect(output).toContainText('Partial response');
  await expect(output).not.toContainText('Completed');
  await expect(page.getByText('Score this output', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Live updates stopped. The server may still be running.')).toBeVisible();

  currentRun = { ...run, status: 'completed', output: 'Final saved response' };
  await expect(output).toContainText('Final saved response');
  await expect(output).toContainText('Completed');
  await expect(page.getByText('Score this output', { exact: true })).toBeVisible();
  expect(starts).toBe(1);
});

test('刷新后的运行从服务端取得失败终态，不再次启动推理', async ({ page }) => {
  currentRun = { ...run };
  await page.goto('/tasks/recovery');
  await page.reload();
  const output = page.locator('.streaming-output');
  await expect(output).toContainText('Running');
  currentRun = { ...run, status: 'error', error: 'Provider could not finish' };
  await expect(output).toContainText('Provider could not finish');
  await expect(output).toContainText('Error');
  await expect(page.getByText('Score this output', { exact: true })).toHaveCount(0);
  expect(starts).toBe(0);
});

async function mockOpenStream(page: Page, ...events: object[]) {
  await page.addInitScript(({ body }) => {
    const realFetch = window.fetch;
    window.fetch = (input, init) => {
      if (input !== '/api/tasks/recovery/run') return realFetch(input, init);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        },
      });
      return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
  }, { body: streamBody(...events) });
}

test('主动停止仅断开实时接收，实时工具轨迹使用当前迭代', async ({ page }) => {
  await mockOpenStream(page,
    created, delta,
    { type: 'agent_iteration', runId: run.id, iteration: 2 },
    { type: 'tool_call', runId: run.id, toolCallId: 'call', toolName: 'list_files', input: {} },
    { type: 'tool_result', runId: run.id, toolCallId: 'call', result: 'Files listed', isError: false },
  );
  await page.goto('/tasks/recovery');
  await page.getByRole('button', { name: 'Run 1 Model', exact: true }).click();
  currentRun = { ...run };
  const trace = page.locator('.iteration-group').filter({ hasText: 'list_files' });
  await expect(trace).toContainText('#2');
  await expect(trace).toContainText('Files listed');
  await page.getByRole('button', { name: 'Stop live updates' }).click();
  await expect(page.getByText('Live updates stopped. The server may still be running.')).toBeVisible();
  const output = page.locator('.streaming-output');
  await expect(output).toContainText('Partial response');
  await expect(output).not.toContainText('Aborted');
  currentRun = { ...run, status: 'completed', output: 'Response saved after stopping live updates' };
  await expect(output).toContainText('Response saved after stopping live updates');
});

test('快模型完成后可即时评分，慢模型与目标草稿不受影响', async ({ page }) => {
  const slow = { ...target, modelId: 'Slow model' };
  const inputSnapshot = { version: 1, prompt: 'Exact prompt sent to fast model', temperature: 0.2, maxTokens: 32, mode: 'simple' };
  let releaseRun!: () => void;
  const runReady = new Promise<void>(resolve => { releaseRun = resolve; });
  await page.route('**/api/tasks/recovery', route => route.fulfill({ json: { ...task, defaultTargets: [target, slow], runs: [] } }));
  await page.route('**/api/runs/run-1', async route => {
    await runReady;
    return route.fulfill({ json: { ...run, status: 'completed', output: 'Complete answer', inputSnapshot } });
  });
  await mockOpenStream(page,
    created,
    { type: 'created', runId: 'slow-run', ...slow },
    { type: 'complete', runId: run.id, output: 'Complete answer', latencyMs: 25, totalMs: 50 },
  );
  await page.goto('/tasks/recovery');
  await page.getByRole('button', { name: 'Run 2 Models', exact: true }).click();
  const fastPanel = page.locator('.panel-wrap').filter({ hasText: target.modelId });
  const slowPanel = page.locator('.panel-wrap').filter({ hasText: slow.modelId });
  await expect(fastPanel.locator('.streaming-output')).toContainText('Completed');
  await expect(slowPanel.locator('.streaming-output')).toContainText('Running');
  const slowTarget = page.locator('.chip-tag').filter({ hasText: slow.modelId });
  await slowTarget.locator('.el-tag__close').click();
  releaseRun();
  await expect(fastPanel.getByRole('button', { name: 'AI Score', exact: true })).toBeEnabled();
  await fastPanel.getByText('Run input snapshot', { exact: true }).click();
  await expect(fastPanel.getByText(inputSnapshot.prompt, { exact: true })).toBeVisible();
  await expect(slowTarget).toHaveCount(0);
  await expect(slowPanel.locator('.streaming-output')).toContainText('Running');
  await expect(page.getByRole('button', { name: 'Stop live updates' })).toBeVisible();
});

test('创建事件丢失时只按服务端 ID 恢复同目标运行，不认作本次请求', async ({ page }) => {
  await page.route('**/api/tasks/recovery/run', route => {
    starts++;
    return route.fulfill({ contentType: 'text/event-stream', body: '' });
  });
  await page.goto('/tasks/recovery');
  const refresh = page.waitForResponse(response => response.url().endsWith('/api/tasks/recovery') && starts === 1);
  await page.getByRole('button', { name: 'Run 1 Model', exact: true }).click();
  await refresh;
  const output = page.locator('.streaming-output');
  const saved = { ...run, provider: { ...provider, name: 'Provider from server record' } };
  currentRun = saved;
  await expect(output).toContainText(saved.provider.name);
  await expect(output).toContainText('Running');
  currentRun = { ...saved, status: 'completed', output: 'Saved in another window' };
  await expect(output).toContainText('Saved in another window');
  await expect(page.getByText('Some requested runs could not be confirmed. The list may include other runs for this task.')).toBeVisible();
  expect(starts).toBe(1);
});

test('离开任务时清理轮询，不把旧任务的运行带到另一个任务', async ({ page }) => {
  currentRun = { ...run };
  const other = { ...task, id: 'other', title: 'Another task', runs: [] };
  await page.route('**/api/tasks', route => route.fulfill({ json: [other] }));
  await page.route('**/api/tasks/other', route => route.fulfill({ json: other }));
  await page.clock.install();
  await page.goto('/tasks/recovery');
  await expect(page.locator('.streaming-output')).toContainText('Running');
  await page.clock.runFor(2_000);
  await expect.poll(() => probes).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByText(other.title, { exact: true }).click();
  await expect(page.getByRole('heading', { name: other.title })).toBeVisible();
  const before = probes;
  await page.clock.runFor(20_000);
  await expect(page.locator('.streaming-output')).toHaveCount(0);
  expect(probes).toBe(before);
});
