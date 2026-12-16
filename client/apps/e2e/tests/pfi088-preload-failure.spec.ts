import { accountA } from '../support/accounts'
import { apiAs } from '../support/api'
import { expect, test } from '../support/test'

// PFI-088: a phone on a settings address loads the settings modal and the workspace home ahead (app/preloadable.tsx). Such a
// load can fail: the page is left while it is under way, or the network loses it. Neither may surface as an uncaught page
// error (the watch fails the test on one), and the module must still load when the screen is drawn later. The order is fixed
// by holding the home module's request until the test lets it fail. The sign-in goes through the page's own request context
// (it shares the cookies), so the page has not loaded the module before the route is in place: WebKit serves a module it
// holds in memory without asking the route.
const homeChunk = '**/assets/HomePage-*.js'

test('a preload that fails reports nothing, and the home still loads when the window widens into the modal', async ({ page, allowProblem }) => {
  // The requests the test refuses; each engine names that its own way, and Firefox warns of the module the second time.
  allowProblem(/^request failed: GET \S+\/assets\/HomePage-\S+\.js /)
  allowProblem(/^console\.error: Failed to load resource: net::ERR_FAILED$/)
  allowProblem(/^console\.warning: \[JavaScript Warning: "Loading failed for the module with source “\S+\/assets\/HomePage-\S+\.js”\."/)
  const workspaceId = await (await apiAs(page.request, accountA.email)).workspaceId()
  let fail = () => {}
  const failed = new Promise<void>((done) => { fail = done })
  let requested = 0
  // The preload and its one more try both fail; the later load is answered.
  await page.route(homeChunk, async (route) => {
    requested += 1
    if (requested > 2) return route.continue()
    await failed
    return route.abort()
  })

  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/w/${workspaceId}/settings/account`)
  await expect(page.locator('.mobile-shell')).toBeVisible()
  // The settings page on a phone loads the home ahead; it fails, twice, while no screen waits for it.
  await expect.poll(() => requested).toBe(1)
  fail()
  await expect.poll(() => requested).toBe(2)
  await expect(page.getByRole('alert')).toHaveCount(0)

  // Wider than a phone: the modal, with the workspace home drawn behind it, which loads the module again.
  await page.setViewportSize({ width: 1366, height: 768 })
  await expect(page.locator('.product-shell')).toBeVisible()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.locator('.home-columns')).toBeAttached()
  expect(requested).toBe(3)
  await expect(page.locator('.render-failure')).toHaveCount(0)
})

test('leaving while the home module is still loading reports nothing', async ({ page, allowProblem }) => {
  allowProblem(/^request failed: GET \S+\/assets\/HomePage-\S+\.js /)
  allowProblem(/^console\.error: Failed to load resource: net::ERR_FAILED$/)
  const workspaceId = await (await apiAs(page.request, accountA.email)).workspaceId()
  let requested = 0
  // The first request is never answered: the navigation below cuts it off, as when a removed member is sent to another
  // page. The next page draws the home behind the settings and loads it as usual.
  await page.route(homeChunk, (route) => {
    requested += 1
    if (requested > 1) return route.continue()
  })
  await page.goto(`/w/${workspaceId}/inbox`)
  await expect(page.locator('.product-shell')).toBeVisible()
  await page.getByRole('link', { name: 'Home', exact: true }).first().click()
  await expect.poll(() => requested).toBe(1)
  await page.goto(`/w/${workspaceId}/settings/account`)
  await expect(page.getByRole('dialog')).toBeVisible()
})

test('a navigation classifies a cut-off lazy screen module consistently', async ({ page, browserName, expectProblem }) => {
  if (browserName === 'firefox') {
    expectProblem(/^navigation cancellation: console\.error: JSHandle@object \(TypeError: error loading dynamically imported module: \S+\/assets\/InboxPage-\S+\.js\)$/)
  }
  if (browserName === 'webkit') {
    expectProblem(/^navigation cancellation: console\.error: (?:React Router caught the following error during render )?TypeError: Importing a module script failed\.$/)
  }

  const workspaceId = await (await apiAs(page.request, accountA.email)).workspaceId()
  let markRequested: () => void = () => undefined
  const loaded = new Promise<void>((resolve) => { markRequested = resolve })
  let rejectModule: () => void = () => undefined
  const rejected = new Promise<void>((resolve) => { rejectModule = resolve })
  let markNavigationRequested: () => void = () => undefined
  const navigationRequested = new Promise<void>((resolve) => { markNavigationRequested = resolve })
  let releaseNavigation: () => void = () => undefined
  const navigationHeld = new Promise<void>((resolve) => { releaseNavigation = resolve })
  let markModuleError: () => void = () => undefined
  const moduleError = new Promise<void>((resolve) => { markModuleError = resolve })
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    if (browserName === 'firefox' && message.text() === 'JSHandle@object') {
      void Promise.all(message.args().map((arg) =>
        arg.evaluate((value: unknown) => value instanceof Error ? `${value.name}: ${value.message}` : '').catch(() => ''),
      )).then((details) => {
        if (details.some((detail) => /^TypeError: error loading dynamically imported module: \S+\.js$/.test(detail))) markModuleError()
      })
    }
    if (browserName === 'webkit' && /Importing a module script failed/.test(message.text())) markModuleError()
  })
  await page.route('**/assets/InboxPage-*.js', async (route) => {
    markRequested()
    await rejected
    await route.abort('failed')
  })
  await page.route(`**/w/${workspaceId}/settings/account`, async (route) => {
    markNavigationRequested()
    await navigationHeld
    await route.continue()
  })

  await page.goto(`/w/${workspaceId}/inbox`)
  await expect(page.locator('.product-shell')).toBeVisible()
  await loaded
  const navigation = page.goto(`/w/${workspaceId}/settings/account`)
  if (browserName === 'firefox') {
    // Start the abort as soon as explicit goto has begun; waiting for the destination route first lets the browser
    // cancel the chunk itself and misses Firefox's route-abort NS_ERROR_FAILURE ordering from the full run.
    rejectModule()
    await Promise.all([navigationRequested, moduleError])
    releaseNavigation()
  } else {
    await navigationRequested
    if (browserName === 'chromium') releaseNavigation()
    else {
      rejectModule()
      await moduleError
      releaseNavigation()
    }
  }
  await navigation
  await expect(page.getByRole('dialog')).toBeVisible()
})
