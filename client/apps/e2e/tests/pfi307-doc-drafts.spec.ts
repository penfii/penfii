import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-307 in a real browser: what only a browser does (Back through the app, `pagehide` on a reload, Web Locks of two tabs).

const PREFIX = 'penfii.doc.editDraft.v2:'
/** The stored edit drafts of one Doc, by their key. */
const drafts = (page: Page, docId: string) => page.evaluate(([prefix, id]) => Object.fromEntries(
  Object.keys(localStorage).filter((key) => key.startsWith(prefix!) && key.includes(`:${id}`)).map((key) => [key, JSON.parse(localStorage.getItem(key)!) as { savedAt: number; seenAt?: number; markdown: string }]),
), [PREFIX, docId])

async function editing(page: Page, workspaceId: string, docId: string, text: string) {
  await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByRole('textbox', { name: 'Document body' }).fill(text)
  await expect.poll(async () => Object.values(await drafts(page, docId)).map((draft) => draft.markdown)).toContain(text)
}

test('a draft discarded on the way out is not offered after Back; one kept by a reload is', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const doc = await api.createDoc(workspaceId, `e2e-pfi307 ${Date.now()}`)
  await logIn(page, accountA.email)

  await editing(page, workspaceId, doc.id, 'to be discarded')
  await page.getByRole('link', { name: 'Inbox' }).first().click()
  await page.getByRole('dialog').getByRole('button', { name: 'Discard and leave' }).click()
  await expect(page).toHaveURL(/\/inbox/)
  expect(await drafts(page, doc.id)).toEqual({})
  await page.goBack()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue editing' })).toHaveCount(0)

  await editing(page, workspaceId, doc.id, 'kept over a reload')
  expect(Object.values(await drafts(page, doc.id))[0]?.seenAt).toBeUndefined()
  // The browser's own "leave the page?" question is answered with leaving.
  page.once('dialog', (dialog) => void dialog.accept())
  await page.reload()
  await expect(page.getByRole('button', { name: 'Continue editing' })).toBeVisible()
  const kept = Object.values(await drafts(page, doc.id))
  expect(kept).toHaveLength(1)
  expect(kept[0]?.seenAt).toBeGreaterThanOrEqual(kept[0]!.savedAt)
})

test('the start of one tab leaves the old draft of another open tab', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const doc = await api.createDoc(workspaceId, `e2e-pfi307 tabs ${Date.now()}`)
  await logIn(page, accountA.email)
  await editing(page, workspaceId, doc.id, 'written in the first tab')
  const gone = `penfii.doc.newDraft.v1:e2e-nobody:${workspaceId}:gone`
  const [key] = Object.keys(await drafts(page, doc.id))
  await page.evaluate(([open, closed]) => {
    const old = Date.now() - 20 * 24 * 60 * 60 * 1000
    const draft = { ...JSON.parse(localStorage.getItem(open!)!), savedAt: old }
    delete draft.seenAt
    localStorage.setItem(open!, JSON.stringify(draft))
    localStorage.setItem(closed!, JSON.stringify({ v: 2, title: 'closed tab', markdown: '', savedAt: old }))
    localStorage.setItem('penfii.docDraftExpiry.since', String(old))
  }, [key, gone])

  const second = await page.context().newPage()
  await second.goto(`/w/${workspaceId}/docs`)
  // New-Doc drafts are swept after the edit drafts: once this one is gone, the open tab's draft has been looked at.
  await expect.poll(() => second.evaluate((closed) => localStorage.getItem(closed), gone)).toBeNull()
  expect(Object.keys(await drafts(second, doc.id))).toEqual([key])
  await second.close()
})
