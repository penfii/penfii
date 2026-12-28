import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-2 R-6, R-7: with the people not to be read, the failure line lay against the sidebar and the page counted "Members: 0".
test('a directory whose people cannot be read says so off the edge and counts nobody', async ({ page, request, allowProblem }) => {
  const workspaceId = await (await apiAs(request, accountA.email)).workspaceId()
  await logIn(page, accountA.email)
  allowProblem(/503 GET .*\/people|status of 503/)
  await page.route('**/v1/workspaces/*/people', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"code":"db_unavailable","message":"unavailable"}' }))
  for (const path of ['directory', 'directory/members']) {
    await page.goto(`/w/${workspaceId}/${path}`)
    const main = page.locator('main')
    const line = main.locator('.teams-page > .query-error')
    await expect(line).toBeVisible({ timeout: 20_000 })
    expect((await line.boundingBox())!.x - (await main.boundingBox())!.x).toBeGreaterThan(8)
    await expect(main).not.toContainText(/Members: 0|People: 0|no team: 0|All 0|On no team 0/)
  }
  // UI-3 R-1: in the narrow side list the sentence wraps, and the button no longer pushes its last line apart.
  await page.goto(`/w/${workspaceId}/directory`)
  const beside = page.locator('.query-error').and(page.locator(':not(main *)')).first().locator('span')
  await expect(beside).toBeVisible({ timeout: 20_000 })
  // Where the sentence breaks depends on the width: try the widths a side list or a small card gives it.
  const uneven = await beside.evaluate((span) => {
    const line = span.parentElement!
    const font = parseFloat(getComputedStyle(span).fontSize)
    const found: string[] = []
    for (let width = 150; width <= 320; width += 5) {
      line.style.width = `${width}px`
      const range = document.createRange()
      range.selectNodeContents(span)
      const tops = [...new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)))]
      const steps = tops.slice(1).map((top, index) => top - tops[index]!)
      if (steps.some((step) => step > font * 1.65)) found.push(`${width}px: ${steps.join(', ')}`)
    }
    return found
  })
  expect(uneven, 'widths at which a line of the sentence stands apart').toEqual([])
})
