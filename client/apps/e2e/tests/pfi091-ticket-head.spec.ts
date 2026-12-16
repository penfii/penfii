import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-091: the ticket panel's header in a panel of the default width (480 px; an overlay at 1100, beside the board at 1366).
// Once the title scrolls away, the compact title in the header must stay readable, and the key and State are never clipped.
// Before the fix the compact title got 0 px and showed one letter. Everything is made for the test (`e2e-pfi091-*`).
const TITLE = 'Schedule the quarterly review of the onboarding flow with design, support and the platform team'

/** What the header shows: the compact title's width and whether anything in the left group is cut off at its edge. */
function header(page: Page) {
  return page.locator('header.ticket-panel-head').evaluate((head) => {
    const cluster = head.querySelector('.head-cluster')?.getBoundingClientRect()
    const clipped = [...head.querySelectorAll('.head-cluster *')]
      .filter((element) => element.getBoundingClientRect().width > 0)
      .some((element) => cluster !== undefined && element.getBoundingClientRect().right > cluster.right + 0.5)
    const compact = head.querySelector('.compact-title-text')
    return { clipped, compactWidth: compact ? compact.getBoundingClientRect().width : null }
  })
}

for (const size of [{ width: 1100, height: 860 }, { width: 1366, height: 900 }]) {
  test(`the ticket header keeps the key, State and the scrolled-away title readable at ${size.width}px`, async ({ page }) => {
    await page.setViewportSize(size)
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-pfi091-${randomUUID().slice(0, 8)}`)
    const description = Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1} of a description long enough to scroll.`).join('\n\n')
    const ticket = await api.createTicket(project.id, TITLE, description)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    const head = page.locator('header.ticket-panel-head')
    await expect(head.getByRole('button', { name: ticket.key })).toBeVisible()
    expect(await header(page)).toEqual({ clipped: false, compactWidth: null })

    await page.locator('.ticket-scroll').evaluate((element) => { element.scrollTop = element.scrollHeight })
    const compact = head.locator('.compact-title-text')
    await expect(compact).toHaveText(TITLE)
    const shown = await header(page)
    expect(shown.clipped).toBe(false)
    // About a dozen characters at least: enough to tell tickets apart (it showed one letter before).
    expect(shown.compactWidth).toBeGreaterThanOrEqual(160)
  })
}
