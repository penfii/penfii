import { defineConfig, devices } from '@playwright/test'
// Temporary: the same specs against the NAS dev stack (QA accounts in the "[QA] deploy smoke" workspace). Not committed.
export default defineConfig({
  testDir: './tests',
  globalSetup: './support/require-test-origin.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: { baseURL: process.env.E2E_BASE_URL, locale: 'en-US', serviceWorkers: 'block', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ].filter((p) => (process.env.E2E_BROWSERS ?? 'chromium').split(',').includes(p.name)),
})
