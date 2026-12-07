import { defineConfig, devices } from '@playwright/test'

// End-to-end tests run against a disposable Compose stack, a real browser and the real server.
// They are not part of `make check`; see docs/development.md ("End-to-end tests") for how and why.
export default defineConfig({
  testDir: './tests',
  globalSetup: './support/require-test-origin.ts',
  // One worker: the tests share one Workspace and a person is signed in once per browser context, but the
  // server rate-limits logins, so runs are kept sequential and each test makes its own data.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL,
    locale: 'en-US',
    // The app registers a service worker for Web Push; WebKit then serves some requests around `page.route`, so tests that
    // fake an answer would not see their route used. Nothing under test needs the worker.
    serviceWorkers: 'block',
    ...(process.env.E2E_TLS_IGNORE_ERRORS ? { ignoreHTTPSErrors: true } : {}),
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // Chromium is the default. `E2E_BROWSERS=chromium,firefox,webkit` adds the others (`npx playwright install firefox webkit`;
  // WebKit also needs the system libraries `npx playwright install-deps webkit` installs).
  projects: [
    // A stack behind a private CA (see docs/development.md): Chromium trusts exactly the key of that certificate, not every certificate.
    { name: 'chromium', use: { ...devices['Desktop Chrome'], ...(process.env.E2E_TLS_SPKI ? { launchOptions: { args: [`--ignore-certificate-errors-spki-list=${process.env.E2E_TLS_SPKI}`] } } : {}) } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ].filter((project) => (process.env.E2E_BROWSERS ?? 'chromium').split(',').includes(project.name)),
})
