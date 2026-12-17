import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-089 / PFI-094: every control reached by the keyboard shows the focus ring. Screen rules that reset a field's resting
// box-shadow (settings forms, the ticket's properties, the Doc tree's search, check boxes and radios) removed the ring, so
// keyboard focus on those fields was invisible. Everything is made for the test (`e2e-pfi089-*`).

/** Presses Tab until the element matching `selector` has focus (at most `limit` presses). */
async function tabTo(page: Page, selector: string, limit = 60) {
  for (let press = 0; press < limit; press++) {
    await page.keyboard.press('Tab')
    if (await page.evaluate((wanted) => document.activeElement?.matches(wanted) ?? false, selector)) return
  }
  throw new Error(`Tab never reached ${selector}`)
}

/** The focused element draws a ring: a visible outline or a box-shadow. */
function focusRing(page: Page) {
  return page.evaluate(() => {
    const element = document.activeElement
    if (!element) return 'nothing focused'
    const style = getComputedStyle(element)
    const outline = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 && !style.outlineColor.endsWith(', 0)')
    const shadow = style.boxShadow !== 'none'
    return outline || shadow ? 'ring' : `no ring on ${element.tagName.toLowerCase()} ${element.getAttribute('aria-label') ?? element.getAttribute('type') ?? ''}`
  })
}

for (const theme of ['light', 'dark'] as const) {
  test(`keyboard focus is visible on form fields, selects, check boxes and the Doc tree search in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.emulateMedia({ colorScheme: theme })
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-pfi089-${randomUUID().slice(0, 8)}`)
    const ticket = await api.createTicket(project.id, 'e2e-pfi089 ticket')

    await page.goto(`/w/${workspaceId}/settings/account`)
    await expect(page.locator('dialog[open] input[type=email]').first()).toBeVisible()
    await tabTo(page, 'dialog[open] input[type=email]')
    expect(await focusRing(page)).toBe('ring')

    await page.goto(`/w/${workspaceId}/settings/notifications`)
    await expect(page.locator('dialog[open] input[type=radio]').first()).toBeVisible()
    await tabTo(page, 'dialog[open] input[type=radio]')
    expect(await focusRing(page)).toBe('ring')
    await tabTo(page, 'dialog[open] input[type=checkbox]')
    expect(await focusRing(page)).toBe('ring')

    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    await expect(page.locator('header.ticket-panel-head')).toBeVisible()
    await page.locator('header.ticket-panel-head').getByRole('button', { name: ticket.key }).focus()
    // X2-08: the State is the State menu's button, not a native select.
    await tabTo(page, 'header.ticket-panel-head button.state-trigger')
    expect(await focusRing(page)).toBe('ring')

    await page.goto(`/w/${workspaceId}/docs`)
    // The sidebar's order is the search box, the Doc home row, then each section's header and its "+" (PFI-155).
    await page.locator('input.doc-tree-search').focus()
    await tabTo(page, '.workspace-nav .side-section-add', 12)
    expect(await focusRing(page)).toBe('ring')
  })
}
