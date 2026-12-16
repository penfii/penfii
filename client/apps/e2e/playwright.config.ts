import { defineConfig, devices } from '@playwright/test'

const artifacts = process.env.E2E_ARTIFACTS_DIR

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
  // One folder per run (run.sh sets E2E_ARTIFACTS_DIR, local and external): traces and screenshots of failures, the HTML
  // report, the run record (run.json, summary.txt: source, engines, command, totals, skips by condition, failures) and the
  // evidence files of support/evidence.ts. Started by hand without it, Playwright's own folders are used.
  ...(artifacts ? { outputDir: `${artifacts}/playwright` } : {}),
  reporter: [['list'], ['html', { outputFolder: artifacts ? `${artifacts}/report` : 'playwright-report', open: 'never' }], ['./support/runRecord.ts']],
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
    // PFI-115 scaled-browser projects: one self-contained block. They run only `tests/pfi115-zoom-*.spec.ts` (the `.map` after the
    // filter keeps these specs out of the three projects above). Chromium and Firefox are launched at a real device-pixel scale,
    // so the page lays out at 640x360 CSS px (a 1280x720 window at 200 %) or 320x256 CSS px (the WCAG 2.2 reflow condition, 400 %); WebKit has no such switch and gets
    // the same CSS size and device pixel ratio from the context, which is a substitute and is named so. No `devices[...]`
    // preset: its fixed ratio cannot be used with a null viewport.
    ...[2, 4].flatMap((scale) => [
      { name: `chromium-zoom${scale * 100}`, testMatch: /pfi115-zoom-.*\.spec\.ts/, use: { browserName: 'chromium' as const, viewport: null, launchOptions: { args: [`--force-device-scale-factor=${scale}`, `--window-size=${1280 / scale},${scale === 4 ? 256 : 720 / scale}`] } } },
      { name: `firefox-zoom${scale * 100}`, testMatch: /pfi115-zoom-.*\.spec\.ts/, use: { browserName: 'firefox' as const, viewport: null, launchOptions: { firefoxUserPrefs: { 'layout.css.devPixelsPerPx': String(scale) } } } },
      { name: `webkit-zoom${scale * 100}`, testMatch: /pfi115-zoom-.*\.spec\.ts/, use: { browserName: 'webkit' as const, viewport: { width: 1280 / scale, height: scale === 4 ? 256 : 720 / scale }, deviceScaleFactor: scale } },
    ]),
  ]
    .filter((project) => (process.env.E2E_BROWSERS ?? 'chromium').split(',').includes(project.name.split('-')[0]))
    .map((project) => (project.name.includes('-zoom') ? project : { ...project, testIgnore: /pfi115-zoom-/ })),
})
