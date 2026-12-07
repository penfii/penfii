import { test, expect } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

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
