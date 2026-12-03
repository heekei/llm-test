import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4188';

export default defineConfig({
  testDir: './tests',
  outputDir: './test-results/production',
  workers: 2,
  use: { baseURL, locale: 'en-US', serviceWorkers: 'block' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  webServer: {
    command: 'node tests/preview-production.mjs',
    url: baseURL,
    reuseExistingServer: false,
  },
});
