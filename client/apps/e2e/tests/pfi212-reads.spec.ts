import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { userSocketReady } from '../support/multiUser'
import { expect, test } from '../support/test'
import { passTime, trackLiveSockets } from '../support/heartbeats'

// PFI-212: the Project Overview read the whole Board for two numbers, and every visible tab asked for the unread Inbox once
// a minute although its socket already says when it changed.

test('the Project Overview shows its numbers without reading the Board', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA overview ${randomUUID().slice(0, 6)}`)
  const done = await owner.createTicket(project.id, 'Finished')
  await owner.createTicket(project.id, 'Open one')
  await owner.createTicket(project.id, 'Open two')
  const board = await owner.board(project.id)
  const doneState = board.columns.find((column) => column.name === 'Done')
  expect(doneState).toBeTruthy()
  await owner.moveTicket(done.id, doneState!.stateId, done.revisionNo)
  await logIn(page, accountA.email)
  const boardReads: string[] = []
  page.on('request', (sent) => {
    if (new URL(sent.url()).pathname === `/v1/projects/${project.id}/board`) boardReads.push(sent.url())
  })

  const ready = userSocketReady(page)
  await page.goto(`/w/${workspaceId}/projects/${project.id}`)
  await ready
  const metric = (name: string) => page.locator('.metric', { has: page.getByText(name, { exact: true }) }).first().locator('strong')
  await expect(metric('Progress')).toHaveText('33%')
  await expect(metric('Tickets')).toHaveText('3')
  await expect(page.getByRole('button', { name: 'Create ticket' })).toBeVisible()
  await page.waitForLoadState('networkidle')
  expect(boardReads).toEqual([])
})

test('an idle tab asks for the unread Inbox at most twice in ten minutes', async ({ page }) => {
  await page.clock.install()
  await trackLiveSockets(page)
  await logIn(page, accountA.email)
  const ready = userSocketReady(page)
  await page.reload()
  await ready
  await page.waitForLoadState('networkidle')
  const isInbox = (url: string) => /\/inbox$/.test(new URL(url).pathname)
  let reads = 0
  let underWay = 0
  page.on('request', (sent) => {
    if (!isInbox(sent.url())) return
    reads += 1
    underWay += 1
  })
  page.on('requestfinished', (sent) => { if (isInbox(sent.url())) underWay -= 1 })
  // A minute at a time, each poll answered before the next can be due: in one jump the polls would share a request.
  for (let minute = 0; minute < 10; minute += 1) {
    await passTime(page, 60_000, 'runFor')
    await page.evaluate(() => undefined)
    await expect.poll(() => underWay).toBe(0)
  }
  expect(reads).toBeLessThanOrEqual(2)
  expect(reads, 'the poll is kept for a socket that died without telling').toBeGreaterThanOrEqual(1)
})
