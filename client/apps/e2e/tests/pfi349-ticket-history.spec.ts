import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, call, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-349: a Ticket's history opens over the panel, compares a version with the one before it, puts chosen fields back
// after showing what that changes, and leaves the Board under it as it was.
type Ticket = { id: string; key: string; revisionNo: number; title: string; priority: string | null; descriptionMd: string }

async function shot(page: Page, name: string) {
  const root = process.env.E2E_ARTIFACTS_DIR
  if (root) await page.screenshot({ path: join(root, 'pfi349', `${name}.png`) })
}

test('a Ticket history compares, restores chosen fields and closes with one Back over the Board as it was', async ({ page, browser, request, watchPage }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi349 ${randomUUID().slice(0, 6)}`)
  const done = (await api.board(project.id)).columns.find((column) => column.name === 'Done')!
  const picked = [await api.createTicket(project.id, 'Picked one'), await api.createTicket(project.id, 'Picked two')]
  for (const ticket of picked) await api.moveTicket(ticket.id, done.stateId, ticket.revisionNo)
  const made = await api.createTicket(project.id, '결제 실패 알림', '10분 안에 상황 채널을 열고 담당자를 지정합니다.\n\n연락 순서를 따릅니다.\n')
  const save = (expectedRevision: number, patch: object) => call<Ticket>(request, 'PATCH', `/v1/tickets/${made.id}`, { expectedRevision, ...patch })
  let now = await save(made.revisionNo, { priority: 'LOW' })
  now = await save(now.revisionNo, { priority: 'HIGH', title: '결제 실패 알림 개선', descriptionMd: '5분 안에 상황 채널을 열고 담당자를 두 명 지정합니다.\n\n연락 순서를 따릅니다.\n\n고객 안내를 올립니다.\n' })
  const board = `/w/${workspaceId}/projects/${project.id}/work`

  await page.setViewportSize({ width: 1440, height: 700 })
  await logIn(page, accountA.email)
  await page.goto(board)
  for (const ticket of picked) await page.getByRole('checkbox', { name: new RegExp(ticket.key) }).check()
  await page.getByText(made.key).first().click()
  const panel = page.getByRole('complementary', { name: 'Ticket detail' })
  await panel.getByRole('tab', { name: 'History' }).click()
  const scrolled = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('*')].filter((element) => !element.closest('dialog') && (element.scrollTop > 0 || element.scrollLeft > 0)).map((element) => `${element.className} ${String(element.scrollTop)} ${String(element.scrollLeft)}`))
  const opener = panel.getByRole('button', { name: `Open v${String(now.revisionNo)}` })
  await opener.scrollIntoViewIfNeeded()
  const before = await scrolled()
  await opener.click()
  const dialog = page.getByRole('dialog')
  const previous = String(now.revisionNo - 1)
  await expect(dialog.getByLabel('Compare with')).toHaveValue(previous)
  await expect(dialog.getByRole('row', { name: /Priority Low High/ })).toBeVisible()
  await expect(dialog.locator('.hview-text ins').first()).toBeVisible()
  await shot(page, 'desktop-changes-light')
  // Three other versions, then one Back.
  await dialog.getByRole('button', { name: /^v2/ }).click()
  await dialog.getByRole('button', { name: /^v1/ }).click()
  await expect(dialog).toContainText('Comments, attachments, dependencies, Sprints and Milestones are not stored in a version.')
  await shot(page, 'desktop-first-light')
  await dialog.getByRole('button', { name: new RegExp(`^v${previous}`) }).click()
  await page.goBack()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(panel).toBeVisible()
  for (const ticket of picked) await expect(page.getByRole('checkbox', { name: new RegExp(ticket.key) })).toBeChecked()
  expect(await scrolled()).toEqual(before)

  // Restore two fields of the first version; the rest stays.
  await opener.click()
  await dialog.getByRole('button', { name: /^v1/ }).click()
  await dialog.getByRole('button', { name: 'Choose fields to restore…' }).click()
  await expect(dialog.getByRole('checkbox', { name: 'Title' })).not.toBeChecked()
  await dialog.getByRole('checkbox', { name: 'Title' }).check()
  await dialog.getByRole('checkbox', { name: 'Description' }).check()
  await shot(page, 'desktop-restore-light')
  // Somebody else saves meanwhile: compared again, the choice kept, nothing sent by itself.
  const theirs = await save(now.revisionNo, { priority: 'URGENT' })
  await expect(dialog).toContainText('The Ticket changed in the meantime.')
  await expect(dialog.getByRole('checkbox', { name: 'Title' })).toBeChecked()
  const sent = page.waitForRequest((asked) => asked.method() === 'POST' && asked.url().endsWith(`/v1/tickets/${made.id}/commands/restore`))
  await dialog.getByRole('button', { name: 'Restore 2 selected' }).click()
  expect((await sent).postDataJSON()).toEqual({ expectedRevision: theirs.revisionNo, sourceRevision: 1, fields: ['title', 'description'] })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const restored = await call<Ticket>(request, 'GET', `/v1/tickets/${made.id}`)
  expect([restored.title, restored.priority, restored.descriptionMd]).toEqual(['결제 실패 알림', 'URGENT', '10분 안에 상황 채널을 열고 담당자를 지정합니다.\n\n연락 순서를 따릅니다.\n'])

  const root = `${board}?panel=ticket:${made.id}&history=current`
  await page.evaluate(() => localStorage.setItem('penfii.theme', 'dark'))
  await page.goto(root)
  await expect(dialog.getByLabel('Compare with')).toBeVisible()
  await shot(page, 'desktop-changes-dark')
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const small = await phone.newPage()
  watchPage(small)
  await logIn(small, accountA.email)
  await small.evaluate(() => localStorage.setItem('penfii.locale', 'ko-KR'))
  for (const theme of ['light', 'dark']) {
    await small.evaluate((value) => localStorage.setItem('penfii.theme', value), theme)
    await small.goto(`${board}?panel=ticket:${made.id}&history=${previous}`)
    const narrow = small.getByRole('dialog')
    await expect(narrow.locator('.hview-text table').first()).toBeVisible()
    await shot(small, `phone-changes-${theme}`)
    await narrow.getByRole('button', { name: '항목 골라 복원…' }).click()
    await expect(narrow.getByRole('checkbox').first()).toBeVisible()
    await shot(small, `phone-restore-${theme}`)
    expect(await small.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  }
  await phone.close()
})

// A Ticket opened outside its Project has no feed: a save by someone else is not seen until the window asks.
test('a restore from a Ticket opened in My Work compares with a save it was not told of', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi349-mine ${randomUUID().slice(0, 6)}`)
  const made = await api.createTicket(project.id, 'Mine before')
  const me = await api.me()
  const save = (expectedRevision: number, patch: object) => call<Ticket>(request, 'PATCH', `/v1/tickets/${made.id}`, { expectedRevision, ...patch })
  const now = await save(made.revisionNo, { assigneeId: me.id, title: `Mine ${made.key}` })

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/my-work`)
  await page.getByText(`Mine ${made.key}`).first().click()
  const panel = page.getByRole('complementary', { name: 'Ticket detail' })
  await expect(panel).toContainText(`Mine ${made.key}`)
  await save(now.revisionNo, { priority: 'URGENT' })
  await panel.getByRole('tab', { name: 'History' }).click()
  await panel.getByRole('button', { name: `Open v${String(now.revisionNo)}` }).click()
  const dialog = page.getByRole('dialog')
  // v2 may be listed as current or not; choose the first version, which differs from now in the title.
  await dialog.getByRole('button', { name: /^v1\b/ }).click()
  await dialog.getByRole('button', { name: 'Choose fields to restore…' }).click()
  await dialog.getByRole('checkbox', { name: 'Title' }).check()
  await dialog.getByRole('button', { name: 'Restore 1 selected' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const restored = await call<Ticket>(request, 'GET', `/v1/tickets/${made.id}`)
  expect([restored.title, restored.priority]).toEqual(['Mine before', 'URGENT'])
})

test('ticking a field leaves a long comparison where it is', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi349-long ${randomUUID().slice(0, 6)}`)
  const lines = (word: string) => Array.from({ length: 80 }, (_, n) => `Paragraph ${String(n)} ${[10, 40, 70].includes(n) ? word : 'stays'}.`).join('\n\n')
  const made = await api.createTicket(project.id, 'A long one', lines('before'))
  const second = await call<Ticket>(request, 'PATCH', `/v1/tickets/${made.id}`, { expectedRevision: made.revisionNo, descriptionMd: lines('after') })
  // A later save, so that the version with the changes can be restored from.
  await call(request, 'PATCH', `/v1/tickets/${made.id}`, { expectedRevision: second.revisionNo, descriptionMd: lines('later') })

  await page.setViewportSize({ width: 1440, height: 800 })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${made.id}&history=${String(second.revisionNo)}`)
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('[data-change]')).toHaveCount(3)
  for (let n = 0; n < 3; n++) await dialog.getByRole('button', { name: 'Next change' }).click()
  await dialog.getByRole('button', { name: 'Choose fields to restore…' }).click()
  const box = dialog.getByRole('checkbox', { name: 'Description' })
  await box.check()
  await expect(dialog.locator('.hview-text [data-change]').first()).toBeAttached()
  await expect(box).toBeInViewport()
})
