import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

test('the search field keeps its distance from the header above it', async ({ page, request }) => {
  const workspaceId = await (await apiAs(request, accountA.email)).workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/search`)
  const header = (await page.locator('.search-page > .page-intro').boundingBox())!
  const field = (await page.locator('.search-page > .search-form input').boundingBox())!
  expect(field.y - (header.y + header.height)).toBeGreaterThanOrEqual(8)
})
