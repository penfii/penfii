import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * Hints that name keys (Ctrl+Enter, Esc, Shift+Enter) show where there is a keyboard and are left out on a phone: a coarse pointer
 * that cannot hover. Chromium and WebKit can emulate that; Firefox cannot.
 */
async function setup(page: import('@playwright/test').Page, request: import('@playwright/test').APIRequestContext) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-hints ${randomUUID().slice(0, 6)}`)
  const doc = await api.createDoc(workspaceId, `e2e-hints doc ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  return { workspaceId, projectId: project.id, docId: doc.id }
}

test.describe('on a desktop', () => {
  test('the create panel says Ctrl+Enter and Esc, and the Doc editor says Shift+Enter', async ({ page, request }) => {
    const { workspaceId, projectId, docId } = await setup(page, request)
    await page.goto(`/w/${workspaceId}/projects/${projectId}/work?panel=ticket-new&newProject=${projectId}`)
    await expect(page.locator('.create-shortcut')).toBeVisible()
    await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
    await page.getByRole('button', { name: /^Edit/ }).first().click()
    await expect(page.locator('.doc-editor-hint')).toBeVisible()
  })
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test('the same screens leave the key hints out', async ({ page, request, browserName }) => {
    test.skip(browserName === 'firefox', 'Firefox cannot emulate a coarse pointer')
    const { workspaceId, projectId, docId } = await setup(page, request)
    expect(await page.evaluate(() => matchMedia('(pointer: coarse) and (hover: none)').matches), 'the emulation is a touch screen').toBe(true)
    await page.goto(`/w/${workspaceId}/projects/${projectId}/work?panel=ticket-new&newProject=${projectId}`)
    await expect(page.locator('aside.create-panel')).toBeVisible()
    await expect(page.locator('.create-shortcut')).toBeHidden()
    // The editor's own shortcut help has no use without a keyboard either: its item is not in the toolbar's overflow menu.
    await page.locator('aside.create-panel').getByRole('button', { name: 'More', exact: true }).first().click()
    await expect(page.getByRole('menuitem').first()).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /Keyboard shortcuts/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
    await page.getByRole('button', { name: /^Edit/ }).first().click()
    await expect(page.locator('.doc-editor-hint')).toHaveCount(1)
    await expect(page.locator('.doc-editor-hint')).toBeHidden()
  })
})
