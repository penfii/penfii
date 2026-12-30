import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, call, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-347/348: a history link opened in a new tab closes with one Back, onto the page under it; and a phone that goes
// back to the list of versions is at the one it was reading.

// Firefox's Back button passes over an entry that a page added before the person did anything on it, and the window's
// step under a linked page is such an entry (Playwright's Back follows the rule; Chromium's does not). Turned off for
// this file in Firefox only: what is checked here is that the two entries are right.
test.use({
  launchOptions: async ({ launchOptions, browserName }, provide) => {
    await provide(browserName === 'firefox' ? { ...launchOptions, firefoxUserPrefs: { ...launchOptions.firefoxUserPrefs, 'browser.navigation.requireUserInteraction': false } } : launchOptions)
  },
})
for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`a history link in a new tab, ${String(size.width)} wide`, async ({ page, request, watchPage }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-pfi347 ${randomUUID().slice(0, 6)}`)
    const ticket = await api.createTicket(project.id, 'Linked history')
    let revision = ticket.revisionNo
    for (let n = 1; n <= 20; n++) revision = (await call<{ revisionNo: number }>(request, 'PATCH', `/v1/tickets/${ticket.id}`, { expectedRevision: revision, title: `Linked history ${String(n)}` })).revisionNo
    const doc = await api.createDoc(workspaceId, `e2e-pfi347 ${randomUUID().slice(0, 6)}`)
    await page.setViewportSize(size)
    await logIn(page, accountA.email)

    const links = [
      `/w/${workspaceId}/docs?doc=${doc.id}&history=current`,
      `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}&history=current`,
    ]
    for (const link of links) {
      const under = link.replace('&history=current', '')
      const tab: Page = await page.context().newPage()
      watchPage(tab)
      await tab.setViewportSize(size)
      const at = () => { const url = new URL(tab.url()); return decodeURIComponent(`${url.pathname}${url.search}`) }
      const window_ = tab.getByRole('dialog')
      // The page before the link. It is one of ours: Firefox keeps no entry for a new tab's empty page.
      const before = `/w/${workspaceId}/saved`
      await tab.goto(before)
      await expect(tab.getByRole('heading', { level: 1 })).toBeVisible()
      await tab.waitForLoadState('networkidle')
      // One Back closes the window only, also after a reload of the window.
      await tab.goto(link)
      await expect(window_).toBeVisible()
      await tab.reload()
      await expect(window_).toBeVisible()
      await tab.goBack()
      await expect(window_).toHaveCount(0)
      expect(at()).toBe(under)
      // Forward opens it again; closing it with its button leaves one Back to the page before the link.
      await tab.goForward()
      await expect(window_).toBeVisible()
      await window_.getByRole('button', { name: 'Close' }).click()
      await expect(window_).toHaveCount(0)
      expect(at()).toBe(under)
      await tab.goBack()
      await expect.poll(at).toBe(before)
      await tab.close()
    }

    if (size.width !== 390) return
    await page.goto(links[1]!)
    const window_ = page.getByRole('dialog')
    // The link names no version: the list is what the window opens with.
    const second = window_.getByRole('button', { name: /^v2\b/ })
    await second.click()
    await window_.getByRole('button', { name: 'List' }).click()
    await expect(second).toBeFocused()
    await expect(second).toBeInViewport()
  })
}
