import { expect, test, type Page } from '@playwright/test';
import type { TaskRun } from '../src/types';

const provider = { id: 'p', name: 'Local provider' };
const task = { id: 'lifecycle', title: 'Run lifecycle', prompt: 'Question', temperature: 0.2, maxTokens: 32, createdAt: '2026-01-02T12:00:00Z' };
const snapshot: NonNullable<TaskRun['inputSnapshot']> = {
  version: 1, prompt: task.prompt, temperature: task.temperature, maxTokens: task.maxTokens, mode: 'simple',
  systemPrompt: null, thinkingBudgetTokens: null, reasoningEffort: null, tools: null,
  maxIterations: null, agentTimeoutSec: null, dockerImage: null, attachmentFiles: null,
};
const first = { id: 'first-run', taskId: task.id, providerId: provider.id, provider, modelId: 'First model', status: 'running', createdAt: task.createdAt } as const;
const second = { ...first, id: 'second-run', modelId: 'Second model' };
const target = (run: typeof first | typeof second) => ({ providerId: provider.id, providerName: provider.name, modelId: run.modelId });
const created = (run: typeof first | typeof second) => ({ type: 'created', runId: run.id, ...target(run) });
const streamUrl = `/api/tasks/${task.id}/run`;

let runs: TaskRun[];
let cancellations: string[];
let starts: number;
let failCancellation: boolean;
let leaveStatusUnchanged: boolean;

function panel(page: Page, model: string) {
  return page.locator('.panel-wrap').filter({ has: page.getByText(model, { exact: true }) });
}

async function mockStream(page: Page) {
  await page.exposeFunction('recordMockStart', () => { starts++; });
  await page.addInitScript(url => {
    const fetch = window.fetch;
    window.fetch = (input, init) => {
      if (input !== url) return fetch(input, init);
      void (window as Window & { recordMockStart: () => Promise<void> }).recordMockStart();
      const stream = new ReadableStream({
        start(controller) {
          window.addEventListener('test-sse', event => {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify((event as CustomEvent).detail)}\n\n`));
          }, { signal: init?.signal ?? undefined });
          init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
        },
      });
      return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
  }, streamUrl);
}

async function emitSse(page: Page, event: object) {
  await page.evaluate(detail => { window.dispatchEvent(new CustomEvent('test-sse', { detail })); }, event);
}

async function confirmCancellation(page: Page, model: string) {
  await panel(page, model).getByRole('button', { name: 'Cancel this run', exact: true }).click({ timeout: 2_000 });
  const dialog = page.getByRole('dialog', { name: 'Cancel run?' });
  await expect(dialog).toContainText(model);
  await expect(dialog).toContainText('The provider may continue charging for this run.');
  await dialog.getByRole('button', { name: 'Cancel this run', exact: true }).click();
}

test.beforeEach(async ({ page }) => {
  runs = [];
  cancellations = [];
  starts = 0;
  failCancellation = false;
  leaveStatusUnchanged = false;
  await page.route(/^https?:\/\/[^/]+\/api\//, route => route.abort());
  await page.route('**/api/providers', route => route.fulfill({ json: [] }));
  await page.route('**/api/models', route => route.fulfill({ json: [] }));
  await page.route('**/api/runs/*/ai-score-status', route => route.fulfill({ json: { processing: false } }));
  await page.route(`**/api/tasks/${task.id}`, route => route.fulfill({ json: { ...task, runs, defaultTargets: [target(first), target(second)] } }));
  await page.route(`**/api/tasks/${task.id}/compare`, route => route.fulfill({ json: { task, runs, blindReviews: [] } }));
  await page.route(/\/api\/runs\/[^/]+$/, route => {
    const run = runs.find(run => route.request().url().endsWith(`/${run.id}`));
    return run ? route.fulfill({ json: run }) : route.fulfill({ status: 404 });
  });
  await page.route('**/api/runs/*/cancel', route => {
    expect(route.request().method()).toBe('POST');
    const run = runs.find(run => route.request().url().endsWith(`/${run.id}/cancel`));
    expect(run).toBeDefined();
    if (!run) return route.fulfill({ status: 404 });
    cancellations.push(run.id);
    if (failCancellation) return route.fulfill({ status: 503 });
    if (!leaveStatusUnchanged) run.status = 'cancelling';
    return route.fulfill({ json: { id: run.id, status: run.status } });
  });
  await page.route(`**${streamUrl}`, route => {
    starts++;
    return route.abort();
  });
});

test('只取消有 ID 的指定运行，保留同批其他运行的流', async ({ page }) => {
  await mockStream(page);
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole('button', { name: 'Run 2 Models', exact: true }).click();
  await expect(panel(page, first.modelId)).toContainText('Pending');
  await expect(page.getByRole('button', { name: 'Cancel this run' })).toHaveCount(0);
  runs = [{ ...first }, { ...second }];
  await emitSse(page, created(first));
  await emitSse(page, created(second));
  await panel(page, first.modelId).getByRole('button', { name: 'Cancel this run', exact: true }).click();
  await page.getByRole('button', { name: 'Keep running', exact: true }).click();
  expect(cancellations).toEqual([]);
  await confirmCancellation(page, first.modelId);
  const cancelled = panel(page, first.modelId);
  await expect(cancelled.getByText('Cancelling', { exact: true })).toBeVisible();
  await expect(cancelled.getByText('Cancelled', { exact: true })).toHaveCount(0);
  await expect(cancelled.getByRole('button', { name: 'Cancel this run' })).toHaveCount(0);
  await emitSse(page, { type: 'cancelled', runId: first.id, output: 'Partial saved answer', thinkingOutput: 'Partial reasoning' });
  await expect(cancelled.getByText('Cancelled', { exact: true })).toBeVisible();
  await expect(cancelled).toContainText('Partial saved answer');
  await expect(cancelled).toContainText('Partial reasoning');
  await expect(cancelled.getByRole('button', { name: 'AI Score' })).toHaveCount(0);
  await emitSse(page, { type: 'delta', runId: second.id, content: 'Sibling still streaming' });
  await expect(panel(page, second.modelId)).toContainText('Sibling still streaming');
  await expect(page.getByRole('button', { name: 'Stop live updates' })).toBeVisible();
  expect(cancellations).toEqual([first.id]);
});

test('停止实时接收不取消运行，取消请求失败以后可以重试并恢复终态', async ({ page }) => {
  await mockStream(page);
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole('button', { name: 'Run 2 Models', exact: true }).click();
  runs = [{ ...first, status: 'running' }];
  await emitSse(page, created(first));
  await page.getByRole('button', { name: 'Stop live updates' }).click();
  await expect(page.getByText('Live updates stopped. The server may still be running.')).toBeVisible();
  expect(cancellations).toEqual([]);

  failCancellation = true;
  await confirmCancellation(page, first.modelId);
  await expect(page.getByText('Could not confirm cancellation. You can try again.')).toBeVisible();
  await expect(panel(page, first.modelId).getByText('Running', { exact: true })).toBeVisible();
  failCancellation = false;
  await confirmCancellation(page, first.modelId);
  await expect(panel(page, first.modelId).getByText('Cancelling', { exact: true })).toBeVisible();
  runs = [{ ...first, status: 'cancelled', output: 'Retained after cancellation' }];
  await expect(panel(page, first.modelId)).toContainText('Retained after cancellation');
  await expect(panel(page, first.modelId).getByText('Cancelled', { exact: true })).toBeVisible();
  expect(cancellations).toEqual([first.id, first.id]);
  expect(starts).toBe(1);
});

test('取消和完成竞态时保留服务端真实已完成记录', async ({ page }) => {
  await mockStream(page);
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole('button', { name: 'Run 2 Models', exact: true }).click();
  await expect(panel(page, first.modelId)).toContainText('Pending');
  runs = [{ ...first, status: 'completed', output: 'Full answer from server', inputSnapshot: snapshot }];
  leaveStatusUnchanged = true;
  await emitSse(page, created(first));
  await confirmCancellation(page, first.modelId);
  await expect(panel(page, first.modelId)).toContainText('Full answer from server');
  await expect(panel(page, first.modelId).getByText('Completed', { exact: true })).toBeVisible();
  await expect(panel(page, first.modelId).getByRole('button', { name: 'AI Score' })).toBeEnabled();
  await expect(panel(page, first.modelId).getByText('Cancelled', { exact: true })).toHaveCount(0);
  expect(cancellations).toEqual([first.id]);
});

test('终态未确认时单独复查，查询失败或仍在运行都不影响同批实时输出', async ({ page }) => {
  await mockStream(page);
  let probes = 0;
  await page.route(`**/api/runs/${first.id}`, route => {
    probes++;
    return probes === 1 ? route.fulfill({ status: 503 }) : route.fulfill({ json: runs[0] });
  });
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole('button', { name: 'Run 2 Models', exact: true }).click();
  const uncertain = panel(page, first.modelId);
  await expect(uncertain).toContainText('Pending');
  runs = [{ ...first }, { ...second }];
  await emitSse(page, created(first));
  await emitSse(page, created(second));
  await emitSse(page, { type: 'delta', runId: first.id, content: 'Partial answer' });
  await emitSse(page, { type: 'status_unconfirmed', runId: first.id, error: 'Could not confirm the final state' });
  await expect.poll(() => probes).toBeGreaterThanOrEqual(2);
  await expect(uncertain.getByRole('status')).toHaveText('Running');
  await expect(uncertain).toContainText('Partial answer');
  await expect(uncertain.getByRole('button', { name: 'AI Score' })).toHaveCount(0);

  runs[0] = { ...first, status: 'cancelling' };
  await expect(uncertain.getByRole('status')).toHaveText('Cancelling');
  await emitSse(page, { type: 'delta', runId: second.id, content: 'Slow sibling still streaming' });
  await expect(panel(page, second.modelId)).toContainText('Slow sibling still streaming');
  await expect(page.getByRole('button', { name: 'Stop live updates' })).toBeVisible();

  runs[0] = { ...first, status: 'interrupted', output: 'Saved partial answer' };
  await expect(uncertain.getByRole('status')).toHaveText('Interrupted');
  await expect(uncertain).toContainText('Saved partial answer');
  expect(cancellations).toEqual([]);
  expect(starts).toBe(1);
});

test('重开页面继续查看取消中的运行，中断和取消记录不能评分', async ({ page }) => {
  runs = [{ ...first, status: 'cancelling' }, { ...second, status: 'cancelled', output: 'Cancelled partial answer', inputSnapshot: snapshot }];
  await page.goto(`/tasks/${task.id}`);
  await page.reload();
  await expect(panel(page, first.modelId).getByText('Cancelling', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Running...', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: /Second model.*Cancelled/ }).click();
  await expect(page.getByText('Cancelled partial answer', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'AI Score' })).toHaveCount(0);

  runs[0] = { ...first, status: 'interrupted', output: 'Interrupted partial answer', inputSnapshot: snapshot };
  await expect(panel(page, first.modelId).getByText('Interrupted', { exact: true })).toBeVisible();
  await expect(panel(page, first.modelId)).toContainText('Interrupted partial answer');
  await expect(page.getByRole('button', { name: 'AI Score' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Blind review', exact: true }).click();
  await expect(page.getByText('Blind review needs two completed runs with non-empty answers.')).toBeVisible();
  expect(cancellations).toEqual([]);
  expect(starts).toBe(0);
});
