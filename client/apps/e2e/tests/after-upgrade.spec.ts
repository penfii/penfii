import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { buildPdf, sendWith, upload } from '../support/pdf'
import { expect, test } from '../support/test'

// PFI-243 B: a tab that stayed open over an upgrade asks for files the server no longer has. It is staged by answering 404 to
// every script not yet loaded and by serving an index that names another entry script. Each place says Penfii was updated,
// keeps the rest of the app and keeps its own close button; nothing reloads by itself.

const UPDATED = 'Penfii has been updated. Reload to go on, and reload your other open Penfii tabs too.'
// What a browser says about a script that is missing, and the render error that follows it.
const MISSING = /404|dynamically imported module|Importing a module script failed|error loading dynamically|Unable to preload CSS|NS_ERROR|Loading failed for the module with source|chunk/i

async function upgradeBehind(page: Page) {
  await page.route('**/assets/**', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'gone' }))
  await page.route((url) => url.pathname === '/', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><script type="module" src="/assets/index-after-upgrade.js"></script>' }))
}

/** Goes to another screen without loading the page again, as a link in the app does. */
async function follow(page: Page, path: string) {
  await page.evaluate((to) => {
    window.history.pushState(null, '', to)
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
  }, path)
}

async function signedIn(page: Page, request: Parameters<typeof apiAs>[0]) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/inbox`)
  await expect(page.getByRole('heading').first()).toBeVisible()
  return { owner, workspaceId }
}

test('a screen not opened yet says Penfii was updated, and the navigation stays', async ({ page, request, allowProblem }) => {
  allowProblem(MISSING)
  const { workspaceId } = await signedIn(page, request)
  await upgradeBehind(page)
  await follow(page, `/w/${workspaceId}/automation`)
  await expect(page.getByRole('alert').filter({ hasText: UPDATED })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Reload', exact: true })).toBeVisible()
  await expect(page.getByRole('navigation').first()).toBeVisible()
})

test('a ticket panel that does not load keeps the page and can be closed', async ({ page, request, allowProblem }) => {
  allowProblem(MISSING)
  const { owner, workspaceId } = await signedIn(page, request)
  const project = await owner.createProject(workspaceId, `e2e-upgrade ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'Open after the upgrade')
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?layout=list`)
  await expect(page.getByText('Open after the upgrade')).toBeVisible()
  await upgradeBehind(page)
  await follow(page, `/w/${workspaceId}/projects/${project.id}/work?layout=list&panel=ticket:${ticket.id}`)
  const panel = page.locator('.detail-panel')
  await expect(panel.getByRole('alert')).toContainText(UPDATED)
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(page.getByText('Open after the upgrade')).toBeVisible()
})

test('a PDF viewer that does not load keeps its dialog and close button', async ({ page, request, allowProblem }) => {
  allowProblem(MISSING)
  const { owner, workspaceId } = await signedIn(page, request)
  const channel = await owner.createChannel(workspaceId, `e2e-upgrade-${randomUUID().slice(0, 6)}`)
  const fileId = await upload(owner, workspaceId, 'e2e-upgrade.pdf', buildPdf(2, 10))
  await sendWith(owner, channel.conversationId, fileId, 'a report')
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const preview = page.getByRole('button', { name: 'Preview: e2e-upgrade.pdf' })
  await expect(preview).toBeVisible()
  await upgradeBehind(page)
  await preview.click()
  const dialog = page.getByRole('dialog', { name: 'PDF viewer' })
  await expect(dialog.getByRole('alert')).toContainText(UPDATED)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(preview).toBeVisible()
})
