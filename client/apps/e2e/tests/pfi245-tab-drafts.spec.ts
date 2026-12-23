import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-245: two tabs writing the same thing keep two drafts, also when one tab is a duplicate of the other. A duplicate
 * gets a copy of sessionStorage, and `window.open(location.href)` copies it the same way; "Duplicate tab" itself cannot
 * be driven.
 */
const tabId = (tab: Page) => tab.evaluate(() => sessionStorage.getItem('penfii.tab.id'))
const stored = (tab: Page, prefix: string) => tab.evaluate((start) => Object.keys(localStorage).filter((key) => key.startsWith(start)).map((key) => localStorage.getItem(key) ?? '').sort(), prefix)

async function duplicate(tab: Page, watchPage: (page: Page) => void): Promise<Page> {
  const opened = tab.waitForEvent('popup')
  await tab.evaluate(() => { window.open(location.href) })
  const copy = await opened
  watchPage(copy)
  return copy
}

/**
 * Waits until the draft lookup the form started when it mounted is over: the lookup asks the lock manager which tabs
 * are open, and a question asked later is answered later. Without this, "nothing was taken over" could pass too early.
 */
const lookedUp = (tab: Page) => tab.evaluate(async () => {
  await navigator.locks.query()
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
})

/** A reload of a tab with unsaved text may ask first. */
async function reload(tab: Page): Promise<void> {
  tab.once('dialog', (dialog) => void dialog.accept())
  await tab.reload()
}

test('a Doc edit in a duplicated tab is its own: saving it leaves the first tab’s text', async ({ page, request, watchPage }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const doc = await api.createDoc(workspaceId, `e2e-dup-doc ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  const edit = (tab: Page) => tab.getByRole('button', { name: 'Edit', exact: true })
  const body = (tab: Page) => tab.getByRole('textbox', { name: 'Document body' })

  await edit(page).click()
  await body(page).fill('AAA from the first tab')
  await expect.poll(async () => (await stored(page, 'penfii.doc.editDraft')).join()).toContain('AAA from the first tab')

  const copy = await duplicate(page, watchPage)
  await edit(copy).click()
  await expect.poll(async () => tabId(copy)).not.toBe(await tabId(page))
  await expect(copy.getByText('Another tab is editing this page.')).toBeVisible()
  await body(copy).fill('BBB from the copy')
  await copy.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(async () => (await api.doc(doc.id)).contentMd).toBe('BBB from the copy')
  await expect.poll(async () => (await stored(page, 'penfii.doc.editDraft')).length).toBe(1)

  await reload(page)
  await page.getByRole('button', { name: 'Continue editing' }).click()
  await expect(body(page)).toHaveValue('AAA from the first tab')
})

test('a comment in a duplicated tab is its own: posting it leaves the first tab’s text', async ({ page, request, watchPage }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-dup-comment ${randomUUID().slice(0, 6)}`)
  const ticket = await api.createTicket(project.id, 'Two tabs comment')
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const panel = (tab: Page) => tab.getByRole('complementary', { name: 'Ticket detail' })
  const box = (tab: Page) => panel(tab).getByRole('textbox', { name: 'Write a comment' })

  await box(page).fill('AAA comment')
  await expect.poll(async () => (await stored(page, 'penfii.commentDraft')).join()).toContain('AAA comment')
  const copy = await duplicate(page, watchPage)
  await expect(box(copy)).toBeVisible()
  await lookedUp(copy)
  await expect(box(copy)).toHaveValue('')
  await box(copy).fill('BBB comment')
  await panel(copy).getByRole('button', { name: 'Comment', exact: true }).click()
  await expect(box(copy)).toHaveValue('')
  await expect.poll(async () => (await stored(page, 'penfii.commentDraft')).length).toBe(1)

  await reload(page)
  await expect(box(page)).toHaveValue('AAA comment')
})

test('a new ticket in a duplicated tab is its own: discarding it leaves the first tab’s text', async ({ page, request, watchPage }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-dup-ticket ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket-new&newProject=${project.id}`)
  const panel = (tab: Page) => tab.locator('aside.create-panel')
  const title = (tab: Page) => panel(tab).getByRole('textbox', { name: /^Title/ })

  await title(page).fill('AAA')
  await expect.poll(async () => (await stored(page, 'penfii.ticketDraft')).length).toBe(1)
  const copy = await duplicate(page, watchPage)
  await expect(title(copy)).toBeVisible()
  await lookedUp(copy)
  await expect(title(copy)).toHaveValue('')
  await expect(panel(copy).getByText(/A draft from another window is kept/)).toHaveCount(0)
  await title(copy).fill('BBB')
  await expect.poll(async () => (await stored(page, 'penfii.ticketDraft')).length).toBe(2)
  // The form offers to discard a draft it restored, so the copy is reloaded first; it keeps its own id and text.
  await reload(copy)
  await expect(title(copy)).toHaveValue('BBB')
  await panel(copy).getByRole('button', { name: 'Discard draft' }).click()
  await copy.getByRole('dialog', { name: 'Discard this ticket draft?' }).getByRole('button', { name: 'Discard' }).click()
  await expect.poll(async () => (await stored(page, 'penfii.ticketDraft')).length).toBe(1)

  await reload(page)
  await expect(title(page)).toHaveValue('AAA')
})

test('two tabs each writing a new Doc keep two drafts; a closed tab’s draft is continued by one', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  await logIn(page, accountA.email)
  const url = `/w/${workspaceId}/docs?draft=1`
  const title = (tab: Page) => tab.getByRole('textbox', { name: 'Title (required)' })
  const drafts = async (tab: Page) => (await stored(tab, 'penfii.doc.newDraft.v1')).map((raw) => (JSON.parse(raw) as { title: string }).title).sort()
  const two = await page.context().newPage()

  await page.goto(url)
  await two.goto(url)
  await title(page).fill(`AAA ${tag}`)
  // Tab 1 is open: tab 2 is not asked about its draft, and writes its own.
  await two.reload()
  await expect(title(two)).toHaveValue('')
  await title(two).fill(`BBB ${tag}`)
  await expect.poll(() => drafts(page)).toEqual([`AAA ${tag}`, `BBB ${tag}`])

  await two.getByRole('button', { name: 'Save', exact: true }).click()
  await two.getByRole('dialog').getByRole('button', { name: /^(Create|Save and create)$/ }).click()
  await expect(two).toHaveURL(/[?&]doc=/)
  await expect.poll(() => drafts(page)).toEqual([`AAA ${tag}`])
  await reload(page)
  await expect(title(page)).toHaveValue(`AAA ${tag}`)

  await two.goto(url)
  await title(two).fill(`CCC ${tag}`)
  await two.getByRole('button', { name: 'Discard', exact: true }).click()
  await reload(page)
  await expect(title(page)).toHaveValue(`AAA ${tag}`)

  // Tab 1 closes: its draft is offered, and moves only when asked for.
  const closed = await tabId(page)
  await page.close()
  await expect.poll(() => two.evaluate(async (id) => !(await navigator.locks.query()).held?.some((lock) => lock.name === `penfii.tab:${id ?? ''}`), closed)).toBe(true)
  await two.goto(`/w/${workspaceId}/docs`)
  const card = two.getByRole('region', { name: 'Draft in progress' })
  await expect(card).toContainText(`AAA ${tag}`)
  await card.getByRole('button', { name: 'Continue' }).click()
  await expect(title(two)).toHaveValue(`AAA ${tag}`)
  await expect.poll(() => drafts(two)).toEqual([`AAA ${tag}`])
  await two.getByRole('button', { name: 'Discard', exact: true }).click()
  await expect.poll(() => drafts(two)).toEqual([])
})
