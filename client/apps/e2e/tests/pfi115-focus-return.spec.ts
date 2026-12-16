import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-115 / PFI-105 (M66): "Create ticket" from a selection in the Doc page or from a Doc comment's menu. When the form closes
 * (Cancel, Esc, Back or success) focus goes back to the control it came from if that control is still there, and to the
 * logical place of the original selection or comment if it is not (the selection toolbar is gone while the form is open, and a
 * menu item is gone when its menu closes). The selection, the scroll and the keyboard's way back in are kept; no control is
 * made up to hold the focus. Data: `e2e-pfi115-*`.
 */
const HEADERS = { 'x-penfii-client': '1' }

async function call<T>(request: APIRequestContext, method: 'GET' | 'POST', path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.ok(), `${method} ${path} -> ${response.status()}: ${text}`).toBe(true)
  return (text ? JSON.parse(text) : undefined) as T
}

const form = (page: Page) => page.locator('.create-form')
const createButton = (page: Page) => form(page).getByRole('button', { name: /^Create/ }).last()

/** Where the keyboard focus is, in words a failure message can use. */
const focused = (page: Page) => page.evaluate(() => {
  const element = document.activeElement
  if (!element || element === document.body) return 'body'
  return `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}.${String(element.className).trim().replace(/\s+/g, '.')}[${element.getAttribute('aria-label') ?? ''}]`
})

async function select(page: Page, wanted: string) {
  await expect(page.locator('.doc-content')).toContainText(wanted)
  await page.locator('.doc-content').evaluate((root, text) => {
    const found = Array.from(root.querySelectorAll('p, li, h1, h2, h3')).find((element) => (element.textContent ?? '').includes(text))
    if (!found) throw new Error(`text not found: ${text}`)
    const range = document.createRange()
    range.selectNodeContents(found)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }, wanted)
}

async function setup(request: APIRequestContext) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `e2e-pfi115-${tag}`)
  const filler = Array.from({ length: 40 }, (_, index) => `Filler paragraph ${index} of the long page.`).join('\n\n')
  const sentence = `Pick this sentence ${tag} please.`
  const doc = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `e2e-pfi115-${tag}`, contentMd: `${filler}\n\n${sentence}\n\n${filler}\n`, visibility: 'PROJECT', scopeProjectId: project.id, projectId: project.id })
  const comment = await call<{ id: string }>(request, 'POST', `/v1/docs/${doc.id}/comments`, { bodyMd: `Please renew the licence ${tag}` })
  return { workspaceId, project, doc, comment, sentence, tag }
}

test('Create ticket from a selection: Go back, Esc and success return the focus to the page text, keep the selection and the scroll, and the keyboard can start again', async ({ page, request, browserName }, info) => {
  const { workspaceId, doc, sentence } = await setup(request)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  await page.getByText(sentence).scrollIntoViewIfNeeded()
  const scrolled = () => page.evaluate(() => Array.from(document.querySelectorAll('*')).map((el) => Math.round((el as HTMLElement).scrollTop)).filter((top) => top > 0))
  await select(page, sentence)
  const scrollBefore = await scrolled()
  expect(scrollBefore.length).toBeGreaterThan(0)

  const backOnTheText = async (how: string) => {
    await expect(form(page), `${how}: the form is closed`).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''), { message: `${how}: the selection is back` }).toBe(sentence)
    await expect.poll(scrolled, { message: `${how}: the scroll is where it was` }).toEqual(scrollBefore)
    // The focus is on the page text (the reading container), not on the page's top or nowhere.
    const place = await focused(page)
    console.log(`FOCUS after ${how}: ${place}`)
    expect(place, `${how}: focus is not lost to the body`).not.toBe('body')
    expect(await page.evaluate(() => document.activeElement?.closest('.doc-content, [data-doc-body]') !== null || document.activeElement?.matches('.doc-content, [data-doc-body], .doc-page') === true), `${how}: focus is in the page text (${place})`).toBe(true)
  }

  // 1. The toolbar's button (the toolbar disappears while the form is open) -> Go back.
  await page.getByRole('button', { name: 'Create ticket from selection' }).click()
  await expect(form(page)).toBeVisible()
  await form(page).getByRole('button', { name: 'Go back' }).click()
  await backOnTheText('Go back')

  // 2. The keyboard: Alt+Shift+T from the restored focus and selection, then Esc.
  await page.keyboard.press('Alt+Shift+T')
  await expect(form(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await backOnTheText('Esc')

  // 3. Tab from there continues in the page, it does not start again at the top of the document.
  await page.keyboard.press('Tab')
  const afterTab = await focused(page)
  console.log(`FOCUS after Tab: ${afterTab}`)
  // Where Tab may go is what the document order after the page text holds (an engine may also skip some controls): the focus is on
  // something after the text, never before it (the skip link, the top of the page); it is on the body only when nothing tabbable follows.
  const continues = await page.evaluate(() => {
    const text = document.querySelector('.doc-content')
    const active = document.activeElement
    if (!text || !active) return 'no text or no focus'
    const tabbable = [...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex="0"]')].filter((element) => !element.hasAttribute('disabled') && element.getClientRects().length > 0)
    const after = tabbable.filter((element) => Boolean(text.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) && !text.contains(element))
    if (active === document.body) return after.length === 0 ? 'ok' : `the focus went to the body although ${after.length} controls follow the text`
    // A notice (Created ..., with its action) is a stop of its own wherever it sits in the document: Firefox goes there first.
    if (active.closest('.notice-host, [role="status"], [role="alert"]')) return 'ok'
    return Boolean(text.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING) || text.contains(active) ? 'ok' : 'the focus went back before the text'
  })
  if (browserName === 'webkit' && continues.startsWith('the focus went to the body')) {
    // WebKit's Tab (without the "press Tab to highlight each item" setting) can leave the page for the browser's own controls from here:
    // the focus is not lost inside the page and does not restart at its top, so it is recorded, not failed.
    info.annotations.push({ type: 'webkit', description: 'Tab from the page text went to the browser (body), not to the next control' })
  } else {
    expect(continues, 'Tab continues after the page text').toBe('ok')
  }
  expect(afterTab).not.toMatch(/skip/i)
  await page.keyboard.press('Shift+Tab')

  // 4. Success.
  await select(page, sentence)
  await page.keyboard.press('Alt+Shift+T')
  await createButton(page).click()
  await expect(page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
  await backOnTheText('success')
})

test('Create ticket from a comment menu: Esc, Go back and success return the focus to that comment\'s "More actions" button', async ({ page, request }) => {
  const { workspaceId, doc, comment, project } = await setup(request)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  const item = page.locator(`[data-comment-id="${comment.id}"]`)
  const trigger = item.getByRole('button', { name: /^More actions for/ })
  const open = async () => {
    await trigger.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('menuitem', { name: 'Create ticket' }).focus()
    await page.keyboard.press('Enter')
    await expect(form(page)).toBeVisible()
  }
  await open()
  await page.keyboard.press('Escape')
  await expect(form(page)).toHaveCount(0)
  console.log(`FOCUS after comment Esc: ${await focused(page)}`)
  await expect(trigger, 'Esc: focus is back on the comment\'s menu button').toBeFocused()

  await open()
  await form(page).getByRole('button', { name: 'Go back' }).click()
  await expect(form(page)).toHaveCount(0)
  console.log(`FOCUS after comment Go back: ${await focused(page)}`)
  await expect(trigger, 'Go back: focus is back on the comment\'s menu button').toBeFocused()

  await open()
  await createButton(page).click()
  await expect(page.locator('.notice-text', { hasText: /^Created / })).toBeVisible()
  expect(project.id).toBeTruthy()
  console.log(`FOCUS after comment success: ${await focused(page)}`)
  await expect(trigger, 'success: focus is back on the comment\'s menu button').toBeFocused()
})
