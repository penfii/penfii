import type { Page, Request, Route } from '@playwright/test'
import { test, expect } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { LazyModules } from '../support/browserProblems'

test('a reload classifies an in-flight workspace request abort as navigation cancellation', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  await logIn(page, accountA.email)

  let markSpaceStarted: () => void = () => undefined
  const spaceStarted = new Promise<void>((resolve) => { markSpaceStarted = resolve })
  await page.route(`**/v1/workspaces/${workspaceId}/space`, async () => {
    markSpaceStarted()
    await new Promise<never>(() => undefined)
  })
  await page.goto(`/w/${workspaceId}`)
  await spaceStarted
  await page.reload()
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}$`))
})

test('an aborted request without an explicit navigation is a problem for the browser watch', async ({ page, expectProblem, allowProblem }) => {
  // The watch must report it as `request failed`, not as a navigation cancellation; the test passes only when it did.
  expectProblem(/^request failed: GET \S+\/v1\/workspaces\/0{8}-0{4}-4000-8000-0{12}\/space /)
  // The engine's own console line for the same failed request is expected too.
  allowProblem(/^console\.error: .*(Failed to load resource|Fetch API cannot load|Load failed|Cross-Origin Request Blocked)/)
  const baseURL = process.env.E2E_BASE_URL
  if (!baseURL) throw new Error('E2E_BASE_URL is required')
  const url = new URL('/v1/workspaces/00000000-0000-4000-8000-000000000000/space', baseURL).toString()
  let intercepted = false
  await page.route(url, async (route) => {
    intercepted = true
    await route.abort('failed')
  })

  await page.evaluate(async (target) => { await fetch(target).catch(() => undefined) }, url)
  expect(intercepted).toBe(true)
})

// A lazy screen module that is still on the wire when the page is left is cut off with the old document. The order is fixed by
// holding the module's request. The sign-in goes through the page's own request context (it shares the cookies), so the page
// has not loaded the module before the route is in place.
const homeChunk = '**/assets/HomePage-*.js'
const moduleWarning = String.raw`console\.warning: \[JavaScript Warning: "Loading failed for the module with source “\S+/assets/HomePage-\S+\.js”\.`

async function openHomeWithItsModuleHeld(page: Page, onRequest: (route: Route, nth: number) => unknown) {
  const workspaceId = await (await apiAs(page.request, accountA.email)).workspaceId()
  let requested = 0
  await page.route(homeChunk, (route) => onRequest(route, ++requested))
  await page.goto(`/w/${workspaceId}/inbox`)
  await expect(page.locator('.product-shell')).toBeVisible()
  await page.getByRole('link', { name: 'Home', exact: true }).first().click()
  await expect.poll(() => requested).toBe(1)
  return { requested: () => requested }
}

test('Firefox\'s warning of a module load counts as a navigation cancellation only for a load a navigation cut off', () => {
  const url = 'http://127.0.0.1/assets/HomePage-abc.js'
  const warning = `[JavaScript Warning: "Loading failed for the module with source “${url}”." {file: "http://127.0.0.1/assets/index.js" line: 0}]`
  const module = { method: () => 'GET', url: () => url } as unknown as Request
  const modules = new LazyModules()
  modules.requested(module)
  expect(modules.isCutOffWarning(warning)).toBe(false)
  modules.navigationStarts()
  modules.navigationArrived()
  expect(modules.isCutOffWarning(warning)).toBe(true)
  // One warning for each cut-off load.
  expect(modules.isCutOffWarning(warning)).toBe(false)
})

test('a reload that cuts off a lazy module on the wire is a navigation cancellation', async ({ page, browserName, expectProblem }) => {
  // Firefox may also warn that the module did not load; whether the page being left still says so is the engine's timing
  // (never, in 20 of 20 runs of 0.8.0). A warning that does arrive and is not classified fails the test as a problem, and
  // the rule that classifies it is checked below without an engine.
  if (browserName === 'firefox') expectProblem(/^navigation cancellation: GET \S+\/assets\/HomePage-\S+\.js \(NS_BINDING_ABORTED\)$/)
  // The first request is never answered; the next document's is.
  await openHomeWithItsModuleHeld(page, (route, nth) => (nth > 1 ? route.continue() : undefined))
  await page.reload()
  await expect(page.locator('.home-columns')).toBeVisible()
})

test('a lazy module that fails without a navigation is a problem for the browser watch', async ({ page, browserName, expectProblem, allowProblem }) => {
  expectProblem(/^request failed: GET \S+\/assets\/HomePage-\S+\.js /)
  if (browserName === 'firefox') expectProblem(new RegExp(`^${moduleWarning}`))
  // What each engine and the app say besides about a module that could not be loaded.
  allowProblem(/^console\.error: .*(Failed to load resource|Importing a module script failed|[Ee]rror loading dynamically imported module|Failed to fetch dynamically imported module|JSHandle@object)/)
  allowProblem(/^page error: .*(Importing a module script failed|error loading dynamically imported module|Failed to fetch dynamically imported module)/)
  let fail = () => {}
  const failed = new Promise<void>((resolve) => { fail = resolve })
  // Refused while the page stays: the load and the app's one more try.
  const home = await openHomeWithItsModuleHeld(page, async (route) => {
    await failed
    await route.abort('failed')
  })
  fail()
  await expect.poll(home.requested).toBe(2)
  await expect(page.getByRole('alert').first()).toBeVisible()
})

test('a lazy module that fails in the document loaded by a reload is a problem for the browser watch', async ({ page, browserName, expectProblem, allowProblem }) => {
  expectProblem(/^request failed: GET \S+\/assets\/HomePage-\S+\.js /)
  if (browserName === 'firefox') expectProblem(new RegExp(`^${moduleWarning}`))
  // What each engine and the app say besides about a module that could not be loaded.
  allowProblem(/^console\.error: .*(Failed to load resource|Importing a module script failed|[Ee]rror loading dynamically imported module|Failed to fetch dynamically imported module|JSHandle@object)/)
  allowProblem(/^page error: .*(Importing a module script failed|error loading dynamically imported module|Failed to fetch dynamically imported module)/)
  // The first load is cut off by the reload; the same address is then refused to the new document.
  const home = await openHomeWithItsModuleHeld(page, (route, nth) => (nth > 1 ? route.abort('failed') : undefined))
  await page.reload()
  await expect.poll(home.requested).toBeGreaterThanOrEqual(2)
  await expect(page.getByRole('alert').first()).toBeVisible()
})
