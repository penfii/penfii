import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, callStatus, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-323, in the real app: a start whose answer is lost is said in its dialog, sent again with the same key, and closes by
// itself once the plan shows the running Sprint; the figures of that Sprint then follow a Ticket that somebody finishes.
test('a start with a lost answer ends as started, and the figures follow the work', async ({ page, request, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = `e2e-sprintdlg-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspaceId, tag)
  const sprint = await api.createSprint(project.id, `${tag} one`, '2027-03-01', '2027-03-14')
  const tickets = [await api.createTicket(project.id, `${tag} first`), await api.createTicket(project.id, `${tag} second`)]
  for (const ticket of tickets) expect((await callStatus(request, 'POST', `/v1/tickets/${ticket.id}/commands/assign-sprint`, { sprintId: sprint.id })).status).toBe(200)

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
  const card = page.locator('article', { hasText: `${tag} one` })
  await card.getByRole('button', { name: 'Start' }).click()
  const dialog = page.getByRole('dialog', { name: `${tag} one` })

  // Both starts are broken off on purpose; nothing else may fail.
  allowProblem(new RegExp(`^request failed: POST .*/v1/sprints/${sprint.id}/commands/start \\(`))
  allowProblem(/Failed to load resource: net::ERR_FAILED/)
  // The first press never reaches the server; the second is carried out, and only its answer is lost.
  const keys: string[] = []
  await page.route(`**/v1/sprints/${sprint.id}/commands/start`, async (route) => {
    keys.push(route.request().headers()['idempotency-key'] ?? '')
    if (keys.length === 2) expect((await route.fetch()).status()).toBe(200)
    await route.abort()
  })
  await dialog.getByRole('button', { name: 'Start' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('No answer came back. You can press again: it will not be done twice.')
  await dialog.getByRole('button', { name: 'Start' }).click()
  await expect(page.getByText(`Sprint '${tag} one' has started.`)).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(keys).toHaveLength(2)
  expect(keys[1]).toBe(keys[0])
  expect(keys[0]).not.toBe('')

  const strip = card.locator('.sprint-strip')
  await expect(strip).toHaveText('Start 2 tasks · done 0 tasks · left 2 tasks · scope changes 0')
  const board = (await callStatus<{ states: Array<{ id: string; category: string }> }>(request, 'GET', `/v1/projects/${project.id}/board`)).body
  const done = board.states.find((state) => state.category === 'DONE')!
  const first = (await callStatus<{ revisionNo: number }>(request, 'GET', `/v1/tickets/${tickets[0].id}`)).body
  expect((await callStatus(request, 'POST', `/v1/tickets/${tickets[0].id}/commands/change-status`, { expectedRevision: first.revisionNo, statusId: done.id })).status).toBe(200)
  await expect(strip).toHaveText('Start 2 tasks · done 1 tasks · left 1 tasks · scope changes 0')
})

// On a phone the row of the buttons is pinned over the text of a long dialog: what the press came to must be seen there, not behind it.
test('on a phone a close that fails says so where the button was pressed', async ({ page, request, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = `e2e-sprintdlg-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspaceId, tag)
  const sprint = await api.createSprint(project.id, `${tag} one`, '2027-03-01', '2027-03-14')
  for (let index = 0; index < 8; index += 1) {
    const ticket = await api.createTicket(project.id, `${tag} a title that takes two lines on a phone ${index}`)
    expect((await callStatus(request, 'POST', `/v1/tickets/${ticket.id}/commands/assign-sprint`, { sprintId: sprint.id })).status).toBe(200)
  }
  expect((await callStatus(request, 'POST', `/v1/sprints/${sprint.id}/commands/start`, { expectedVersion: 1 })).status).toBe(200)

  allowProblem(new RegExp(`^request failed: POST .*/v1/sprints/${sprint.id}/commands/complete \\(`))
  allowProblem(/Failed to load resource: net::ERR_FAILED/)
  await page.route(`**/v1/sprints/${sprint.id}/commands/complete`, (route) => route.abort())
  await page.setViewportSize({ width: 390, height: 844 })
  await logIn(page, accountA.email)
  for (const size of ['100%', '200%']) {
    await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
    await page.evaluate((fontSize) => {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(`html { font-size: ${fontSize} }`)
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
    }, size)
    await page.locator('article', { hasText: `${tag} one` }).getByRole('button', { name: 'Complete' }).click()
    const dialog = page.getByRole('dialog', { name: `${tag} one` })
    const press = dialog.getByRole('button', { name: 'Close Sprint' })
    await expect(press).toBeEnabled()
    // Longer than the screen, and read from its beginning: the row of the buttons lies over the text.
    expect(await dialog.evaluate((box) => [box, ...box.querySelectorAll('*')].some((part) => part.scrollHeight > part.clientHeight + 100 && /auto|scroll/.test(getComputedStyle(part).overflowY)))).toBe(true)
    await press.click()
    const alert = dialog.getByRole('alert')
    await expect(alert).toHaveText('No answer came back. You can press again: it will not be done twice.')
    await expect(alert).toBeInViewport({ ratio: 1 })
    // Nothing lies over it, and the button is still beside it.
    expect(await alert.evaluate((text) => {
      const { left, right, top, bottom } = text.getBoundingClientRect()
      return [top + 2, (top + bottom) / 2, bottom - 2].every((y) => text.contains(document.elementFromPoint((left + right) / 2, y)))
    })).toBe(true)
    await expect(press).toBeInViewport({ ratio: 1 })
  }
})
