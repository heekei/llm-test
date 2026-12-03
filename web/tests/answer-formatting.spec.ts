import { expect, test } from '@playwright/test';

const imageOrigin = 'https://images.example.invalid';
const markdown = [
  '**Summary**',
  '```text\n<button>Example</button>\n```',
  '<button type="button">Example</button>',
  '- [x] Done\n  - [ ] Nested pending\n  - [X] Nested done\n- [ ] Pending',
  `![Diagram with *details* <summary> & checks](${imageOrigin}/markdown.png)`,
  `<img src="${imageOrigin}/html.png" alt="Raw image">`,
  '[Unsafe Markdown link](javascript:void%280%29)',
  '<a href="javascript:void(0)" onclick="return false">Unsafe HTML link</a>',
  '[Safe link](https://example.invalid)',
].join('\n\n');
const run = { id: 'sample', taskId: 'task', providerId: 'provider', modelId: 'sample-model', status: 'running', output: markdown, thinkingOutput: markdown, createdAt: '2026-01-02T00:00:00Z' };
const task = { id: 'task', title: 'Formatting', prompt: 'Format an answer', criteria: [], runs: [run] };

for (const [url, selectors] of [
  ['/compare/task', ['.col-output']],
  ['/tasks/task', ['.panel-body', '.thinking-body']],
] as const) {
  test(`${url} 保留 Markdown 语义且不加载图片或渲染控件`, async ({ page }) => {
    await page.route(request => request.pathname.startsWith('/api/'), route => {
      const path = new URL(route.request().url()).pathname;
      const json = path.endsWith('/compare') ? { task, runs: [run], blindReviews: [] }
        : path.endsWith('/tasks/task') ? task : path.endsWith('ai-score-status') ? { processing: false } : [];
      return route.fulfill({ json });
    });
    const imageRequests: string[] = [];
    await page.route(`${imageOrigin}/**`, route => {
      imageRequests.push(route.request().url());
      return route.abort();
    });
    await page.goto(url);
    for (const selector of selectors) {
      const output = page.locator(selector);
      await expect(output.locator('strong')).toHaveText('Summary');
      await expect(output.locator('pre code')).toContainText('<button>Example</button>');
      await expect(output.getByRole('button')).toHaveCount(0);
      await expect(output.locator('input, img, [onclick], [href^="javascript:"]')).toHaveCount(0);
      await expect(output.getByRole('link', { name: 'Safe link' })).toHaveAttribute('href', 'https://example.invalid');
      expect.soft(await output.locator(':scope > ul > li').allTextContents()).toEqual([
        expect.stringContaining('[x] Done'), '[ ] Pending',
      ]);
      expect.soft(await output.locator('li > ul > li').allTextContents()).toEqual(['[ ] Nested pending', '[x] Nested done']);
      expect.soft(await output.getByText('Diagram with details <summary> & checks', { exact: true }).isVisible()).toBe(true);
    }
    expect(imageRequests).toEqual([]);
  });
}
