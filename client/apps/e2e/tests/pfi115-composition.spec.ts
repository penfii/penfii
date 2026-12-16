import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-115: what the shared Markdown editor does with the keys of an input method, in the three engines. The events are
 * SYNTHETIC: Korean text is typed as ordinary text, then `compositionstart`, a `keydown` that says `isComposing` with keyCode 229
 * (Enter or Escape) and `compositionend` are dispatched, as a browser reports them while an input method is composing (Safari's
 * late Enter after the composition has ended is the same keydown with isComposing false and keyCode 229). This shows how the page
 * treats those events in each engine; it is NOT a native Korean IME and is not recorded as one. The same scenarios run with a
 * real composition in Chromium in `pfi099-ime.spec.ts` (DevTools protocol). Firefox's touch/mobile emulation is not involved.
 */
type Phase = 'composing' | 'late'

/** Dispatches the keydown an input method makes the browser send (`late`: after compositionend, Safari). */
async function imeKey(target: Locator, key: 'Enter' | 'Escape', phase: Phase) {
  await target.evaluate((element, args) => {
    if (args.phase === 'composing') element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    element.dispatchEvent(new KeyboardEvent('keydown', { key: args.key, code: args.key, isComposing: args.phase === 'composing', keyCode: 229, bubbles: true, cancelable: true }))
    if (args.phase === 'composing') element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
  }, { key, phase })
}

const settle = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))

async function openTicket(page: Page, request: Parameters<typeof apiAs>[0], title: string, extra: () => Promise<void> = async () => {}) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi115-ime-${randomUUID().slice(0, 5)}`)
  await extra()
  const ticket = await api.createTicket(project.id, title)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const panel = page.getByRole('complementary', { name: 'Ticket detail' })
  const box = panel.getByRole('textbox', { name: 'Write a comment' })
  await box.click()
  await expect(box).toBeFocused()
  return { api, workspaceId, project, ticket, panel, box }
}

test.describe('synthetic composition keys in the shared editor (not a native IME)', () => {
  test('ticket comment: the / menu takes no choice on a composing or a late Enter, a plain Enter takes one; Esc while composing leaves the Ticket open', async ({ page, request }) => {
    const { panel, box } = await openTicket(page, request, 'IME slash')
    await page.keyboard.type('/인용')
    const menu = panel.getByRole('listbox')
    await expect(menu.getByRole('option').first()).toBeVisible()
    for (const phase of ['composing', 'late'] as const) {
      await imeKey(box, 'Enter', phase)
      await settle(page)
      await expect(box, `${phase} Enter changed the text`).toHaveValue('/인용')
    }
    // Esc that belongs to the input method must not close the Ticket (nor the menu's text).
    await imeKey(box, 'Escape', 'composing')
    await settle(page)
    await expect(panel).toBeVisible()
    await expect(box).toHaveValue('/인용')
    // The menu can still be used: a plain Enter takes the first choice when the typed word names one.
    await box.fill('/')
    await expect(menu.getByRole('option').first()).toBeVisible()
    await box.press('Enter')
    await expect(box).not.toHaveValue('/')
  })

  test('ticket comment: the @ menu inserts no reference on a composing or a late Enter', async ({ page, request }) => {
    const tag = randomUUID().slice(0, 4)
    const { panel, box, api, project } = await openTicket(page, request, 'IME mention')
    await api.createTicket(project.id, `한글참조 ${tag}`)
    await page.keyboard.type('@한글참조')
    const option = panel.getByRole('listbox').getByRole('option', { name: new RegExp(`한글참조 ${tag}`) })
    await expect(option).toBeVisible()
    for (const phase of ['composing', 'late'] as const) {
      await imeKey(box, 'Enter', phase)
      await settle(page)
      await expect(box, `${phase} Enter changed the text`).toHaveValue('@한글참조')
    }
    await expect(option).toBeVisible()
  })

  test('Doc editor: the / menu and list continuation ignore a composing or a late Enter; a plain Enter works', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const doc = await api.createDoc(workspaceId, `e2e-pfi115-ime-doc-${randomUUID().slice(0, 5)}`)
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.locator('[data-doc-editor] textarea.md-textarea')
    await editor.click()
    await page.keyboard.type('/제목')
    await expect(page.getByRole('listbox').getByRole('option').first()).toBeVisible()
    for (const phase of ['composing', 'late'] as const) {
      await imeKey(editor, 'Enter', phase)
      await settle(page)
      await expect(editor, `${phase} Enter changed the text`).toHaveValue('/제목')
    }
    await editor.fill('- 항목')
    for (const phase of ['composing', 'late'] as const) {
      await imeKey(editor, 'Enter', phase)
      await settle(page)
      await expect(editor, `${phase} Enter continued the list`).toHaveValue('- 항목')
    }
    await editor.press('Enter')
    await expect(editor).toHaveValue('- 항목\n- ')
  })
})
