import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, signedInContext } from '../support/api'

// UI-3 L-1: the server is away for a moment (an upgrade) while somebody writes, and they come back to the tab.
test('a Doc being written stays on screen while the server is away, without a reload', async ({ browser, request, watchPage, allowProblem }) => {
  allowProblem(/502 (GET|POST|PUT) |Failed to load resource/)
  // Coming back reads the Inbox count twice: the focus asks for it, then the live connection's catch-up does, and the
  // second read takes the place of a first that is still on its way.
  allowProblem(/^request failed: GET [^ ]*\/inbox\?state=unread&limit=1 \((net::ERR_ABORTED|NS_BINDING_ABORTED|Load request cancelled)\)$/)
  // The page has heard nothing for six minutes by its clock, so it closes both sockets and opens new ones: Firefox reports
  // the closed ones as dropped.
  allowProblem(/^WebSocket error: \S+\/v1\/ws\/(user|docs\/[\w-]+) \(CLOSE_ABNORMAL\)/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const doc = await owner.createDoc(workspaceId, `QA away ${randomUUID().slice(0, 5)}`)
  const { context, page } = await signedInContext(browser, accountA.email, watchPage)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const surface = page.locator('[data-doc-editor] textarea.md-textarea').first()
  await surface.click()
  await page.keyboard.type('not saved yet')
  await page.evaluate(() => { (window as unknown as { __kept: boolean }).__kept = true })

  await page.route('**/v1/**', (route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<html>bad gateway</html>' }))
  // The tab comes back after a while: what is old is read again, the signed-in person among it.
  await page.clock.setFixedTime(Date.now() + 6 * 60_000)
  const asked = page.waitForResponse((response) => response.url().endsWith('/v1/me') && response.status() === 502)
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    window.dispatchEvent(new Event('focus'))
  })
  await asked
  await expect(surface).toHaveValue('not saved yet')

  await page.unroute('**/v1/**')
  // Asked again by itself now that the server is back.
  await page.waitForResponse((response) => response.url().endsWith('/v1/me') && response.status() === 200)
  await expect(surface).toHaveValue('not saved yet')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept), 'the page was not reloaded').toBe(true)
  await context.close()
})
