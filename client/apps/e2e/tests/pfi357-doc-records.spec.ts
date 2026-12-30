import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { APIRequestContext, Page } from '@playwright/test'
import axe from 'axe-core'
import { accountA, accountB } from '../support/accounts'
import { Api, apiAs, call, logIn } from '../support/api'
import { mcpCall } from '../support/mcp'
import { acquireMcpGrant, type McpGrant } from '../support/mcpGrant'
import { expect, test } from '../support/test'

// PFI-357: what a save replaced stands in the Doc's history beside the Versions. An AI app changes a Doc; a person finds
// the text from just before, compares it, puts it back and deletes one record. A reader's screen and network have none of it.
const HEADERS = { 'x-penfii-client': '1' }
const APP = 'e2e-mcp'
const OWN = '## 연락 순서\n\n당직자는 전화로 담당 팀장에게 알립니다.\n\n연락 기록은 개인 메모에 남깁니다.\n'
const BY_APP = '## 연락 순서\n\n당직자는 상황 채널과 전화로 담당 팀장에게 알립니다.\n\n응답이 없으면 10분 간격으로 두 번 더 시도합니다.\n'

type Doc = { id: string; revisionNo: number; title: string }
let grant: McpGrant | null = null

test.beforeAll(async ({ browser }) => { grant = await acquireMcpGrant(browser, accountA.email) })
test.afterAll(async () => { await grant?.revoke() })

/** A Version, then the person's own save, then two by the AI app and one by the person: two records. */
async function changedByApp(request: APIRequestContext, workspaceId: string, fields: Record<string, unknown>) {
  const made = await call<Doc>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { ...fields, contentMd: '첫 글\n' })
  await call(request, 'POST', `/v1/docs/${made.id}/versions`, { expectedRevisionNo: made.revisionNo })
  const own = await call<Doc>(request, 'PUT', `/v1/docs/${made.id}/content`, { expectedRevisionNo: made.revisionNo, title: fields.title, contentMd: OWN })
  const app = await mcpCall(grant!.token, APP, 'doc_save', { docId: made.id, expectedRevision: own.revisionNo, content: { format: 'markdown', value: BY_APP }, response: 'summary' })
  expect(app.isError, JSON.stringify(app.structured)).toBe(false)
  return call<Doc>(request, 'PUT', `/v1/docs/${made.id}/content`, { expectedRevisionNo: own.revisionNo + 1, title: fields.title, contentMd: `${BY_APP}\n끝.\n` })
}

async function lowContrast(page: Page) {
  await page.evaluate(axe.source)
  return page.evaluate(async () => {
    const run = (window as unknown as { axe: { run: (c: string, o: object) => Promise<{ violations: Array<{ nodes: Array<{ html: string }> }> }> } }).axe.run
    return (await run('dialog[open]', { runOnly: ['color-contrast'] })).violations.flatMap((found) => found.nodes.map((node) => node.html.slice(0, 120)))
  })
}

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`the text from before an AI app changed a Doc is found, compared, restored and deleted (${String(width)})`, async ({ browser, request, watchPage, expectProblem }) => {
    test.skip(!grant, 'needs E2E_MCP_OAUTH=1 or E2E_MCP_TOKEN')
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const title = `e2e-records-${randomUUID().slice(0, 8)}`
    const doc = await changedByApp(request, workspaceId, { title, visibility: 'WORKSPACE' })
    const phone = width < 600
    const context = await browser.newContext({ locale: 'en-US', viewport: { width, height }, ...(phone ? { hasTouch: true, isMobile: true } : {}) })
    // The phone has the largest text, where the names of records take the most room.
    if (phone) await context.addInitScript(() => localStorage.setItem('penfii.display.ui', 'xlarge'))
    const page = await context.newPage()
    watchPage(page)
    const root = process.env.E2E_ARTIFACTS_DIR
    const shot = async (name: string) => { if (root) await page.screenshot({ path: join(root, 'pfi357', `${String(width)}-${name}.png`) }) }
    const dialog = page.getByRole('dialog', { name: 'Version history' })
    const before = dialog.getByRole('button', { name: /Automatic.*Before the e2e-mcp app changed it/ })
    const after = dialog.getByRole('button', { name: new RegExp(`Automatic.*Before ${accountA.name} changed it`) })
    const list = async () => { if (phone) await dialog.getByRole('button', { name: 'List', exact: true }).click() }
    try {
      await logIn(page, accountA.email)
      await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
      await page.getByRole('button', { name: 'History' }).click()
      // The records are newer than the Version, and the saved page is compared with the Version all the same.
      await expect(dialog.locator('.hview-entry')).toHaveCount(4)
      await expect(dialog.locator('.hview-list')).toContainText('are kept for 90 days')
      await shot('list')
      if (phone) await dialog.getByRole('button', { name: /^Saved page/ }).click()
      await expect(dialog.getByLabel('Compare with')).toHaveValue('1')
      await list()

      // What the app changed: the record after it against the one before it.
      await after.click()
      await expect(dialog.locator('.hview-text ins').first()).toContainText('상황 채널과')
      await shot('changes')
      expect(await lowContrast(page)).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      const choice = (await dialog.getByLabel('Compare with').boundingBox())!
      expect(choice.x + choice.width).toBeLessThanOrEqual(width)
      await list()
      await before.click()
      await dialog.getByRole('button', { name: 'Restore this record…' }).click()
      await expect(dialog).toContainText('The saved page is kept as version 2 first')
      await shot('restore')
      const restored = page.waitForRequest((sent) => sent.method() === 'POST' && /\/records\/[0-9a-f-]+\/restore$/.test(sent.url()))
      await dialog.getByRole('button', { name: 'Restore this text' }).click()
      expect((await restored).postDataJSON()).toEqual({ expectedRevisionNo: doc.revisionNo })
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(page.locator('.doc-content')).toContainText('개인 메모')

      // Deleting one: it goes from the list and the line below is read; the other record and the Versions stay.
      await page.getByRole('button', { name: 'History' }).click()
      await after.click()
      await expect(dialog.locator('.hview-text')).toContainText('상황 채널과')
      const link = page.url()
      await dialog.getByRole('button', { name: 'Actions for this record' }).click()
      await page.getByRole(phone ? 'button' : 'menuitem', { name: 'Delete record' }).click()
      const question = page.getByRole('dialog', { name: 'Delete this automatic record?' })
      await expect(question).toContainText('It stays in backups until they are deleted.')
      await shot('delete')
      await question.getByRole('button', { name: 'Delete record' }).click()
      await expect(question).toHaveCount(0)
      await expect(dialog.locator('.hview-text')).toContainText('개인 메모')
      // One Back closes the window, also after the question had its own step on a phone.
      await page.goBack()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(page.locator('.doc-content')).toContainText('개인 메모')
      expectProblem(/404 GET .*\/records\/|status of 404/)
      await page.goto(link)
      await expect(dialog).toContainText('This record cannot be found. It was deleted, or you cannot see it.')
      await shot('missing')
      await list()
      await expect(before).toBeVisible()
      await expect(after).toHaveCount(0)
      await expect(dialog.getByRole('button', { name: /^Version [12]/ })).toHaveCount(2)
      await dialog.getByRole('button', { name: 'Versions only' }).click()
      // The saved page and the two Versions.
      await expect(dialog.locator('.hview-entry')).toHaveCount(3)
    } finally {
      await context.close()
      await request.fetch(`/v1/docs/${doc.id}`, { method: 'DELETE', headers: HEADERS })
    }
  })
}

test('a reader has no records on the screen or in the network, and who loses the edit right loses them at once', async ({ page, request, allowProblem }) => {
  test.skip(!grant, 'needs E2E_MCP_OAUTH=1 or E2E_MCP_TOKEN')
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const title = `e2e-history-access-${randomUUID().slice(0, 8)}`
  await logIn(page, accountB.email)
  let docId = ''
  try {
    const other = (await new Api(page.request).me()).id
    const mine = (await owner.me()).id
    const share = (role: string) => call(request, 'PUT', `/v1/docs/${docId}/participants`, { participants: [{ userId: mine, role: 'MANAGER' }, { userId: other, role }] })
    docId = (await changedByApp(request, workspaceId, { title, visibility: 'RESTRICTED', participants: [{ userId: other, role: 'EDITOR' }] })).id
    const dialog = page.getByRole('dialog', { name: 'Version history' })
    await page.goto(`/w/${workspaceId}/docs?doc=${docId}&history=current`)
    await dialog.getByRole('button', { name: /Automatic.*Before the e2e-mcp app changed it/ }).click()
    await expect(dialog.locator('.hview-text')).toContainText('개인 메모')
    // An editor who is no manager is offered no deletion.
    await expect(dialog.getByRole('button', { name: 'Restore this record…' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Actions for this record' })).toHaveCount(0)
    // A read on its way at that moment may be refused.
    allowProblem(/403/)
    await share('VIEWER')
    await expect(dialog.locator('.hview-entry')).toHaveCount(2)
    await expect(dialog).not.toContainText('개인 메모')

    const asked: string[] = []
    page.on('request', (sent) => { if (sent.url().includes('/records')) asked.push(sent.url()) })
    await page.goto(`/w/${workspaceId}/docs?doc=${docId}&history=current`)
    await expect(dialog.locator('.hview-text')).toContainText('상황 채널과')
    await expect(dialog.locator('.hview-entry')).toHaveCount(2)
    await expect(dialog).not.toContainText(/automatic|record/i)
    await expect(dialog.getByRole('button', { name: 'Versions only' })).toHaveCount(0)
    expect(asked).toEqual([])
  } finally {
    if (docId) await request.fetch(`/v1/docs/${docId}`, { method: 'DELETE', headers: HEADERS })
  }
})

// A menu opens as a sheet on a phone. In the history window, a modal dialog, the sheet has to lie in the dialog (the test
// above). The settings, a dialog on a wide window, are a page on a phone: their menus open over the page.
test('the menus of the settings can be used on a phone', async ({ browser, request, watchPage }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const name = `e2e-menu-${randomUUID().slice(0, 8)}`
  const project = await api.createProject(workspaceId, name)
  await call(request, 'POST', `/v1/projects/${project.id}/commands/trash`, {})
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const page = await context.newPage()
  watchPage(page)
  try {
    await logIn(page, accountA.email)
    for (const [path, menu] of [['admin/members', new RegExp(`^Actions for ${accountB.name}`)], ['space-trash', `Actions for ${name}`]] as const) {
      await page.goto(`/w/${workspaceId}/settings/${path}`)
      await page.getByRole('button', { name: menu }).click()
      const sheet = page.getByRole('dialog', { name: menu })
      await expect(sheet.locator('.m-sheet-row').first()).toBeVisible()
      await sheet.getByRole('button', { name: 'Close' }).click()
      await expect(sheet).toHaveCount(0)
      await expect(page.getByRole('button', { name: menu })).toBeFocused()
    }
  } finally {
    await context.close()
  }
})
