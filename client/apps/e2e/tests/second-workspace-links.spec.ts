import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-226 item 2: a link into another Workspace of the same person opens that Workspace, and a person who is not in it is
// told that and nothing about the target. `e2e-two@example.test` is a member of the stack's Workspace and owner of
// "E2E Second" (seed-second-workspace.sh); accountA is only in the first. Left behind: `e2e-2ws-*` Projects and channels.

test.skip(process.env.E2E_SECOND_WORKSPACE !== '1', 'needs the second Workspace that run.sh seeds (E2E_SECOND_WORKSPACE=1)')

const EMAIL = 'e2e-two@example.test'
const WRITE = () => ({ 'x-penfii-client': '1', 'idempotency-key': randomUUID() })

test('a ticket link and a message link into another Workspace switch to it, and say nothing to a person outside it', async ({ page, browser, request, allowProblem }) => {
  const api = await apiAs(request, EMAIL)
  const listed = (await (await request.get('/v1/workspaces', { headers: WRITE() })).json()) as Array<{ id: string; name: string }>
  const second = listed.find((workspace) => workspace.name === 'E2E Second')!
  const first = listed.find((workspace) => workspace.id !== second.id)!
  const tag = randomUUID().slice(0, 8)
  const title = `e2e-2ws ticket ${tag}`
  const body = `e2e-2ws message ${tag}`
  const project = await api.createProject(second.id, `e2e-2ws-${tag}`)
  const ticket = await api.createTicket(project.id, title)
  const channel = await api.createChannel(second.id, `e2e-2ws-${tag}`)
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: WRITE(), data: { bodyMd: body, threadRootId: null, replyToId: null } })
  expect(sent.ok(), await sent.text()).toBe(true)
  const { id: messageId } = (await sent.json()) as { id: string }

  const ticketLink = `/w/${second.id}/tickets/${ticket.key}`
  const messageLink = `/w/${second.id}/c/${channel.conversationId}?message=${messageId}`
  const switcher = (name: string) => page.getByRole('button', { name: `Switch workspace: ${name}` })

  // /t/<key> asks the remembered Workspace first, which does not know the key, and then the other one.
  allowProblem(/^404 GET .*\/v1\/workspaces\/[0-9a-f-]+\/tickets\/by-key\//)
  allowProblem(/^console\.error: Failed to load resource: .*404/)
  await logIn(page, EMAIL)
  for (const [link, shown] of [
    [ticketLink, () => page.getByText(title).first()],
    [messageLink, () => page.getByText(body).first()],
    // The address an Automation rule writes names no Workspace: the key is found in the other one.
    [`/t/${ticket.key}`, () => page.getByText(title).first()],
  ] as const) {
    await page.goto(`/w/${first.id}`)
    await expect(switcher(first.name)).toBeVisible()
    await page.goto(link)
    await expect(shown()).toBeVisible()
    await expect(switcher(second.name)).toBeVisible()
  }

  const outsider = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  try {
    const theirs = await outsider.newPage()
    // This page is not watched: the refused answers (403, 404) are what is being checked.
    await logIn(theirs, accountA.email)
    await theirs.goto(ticketLink)
    await expect(theirs.locator('[data-state="workspace-unavailable"]')).toBeVisible()
    await expect(theirs.getByText(title)).toHaveCount(0)
    await theirs.goto(messageLink)
    await expect(theirs.getByText('This message cannot be opened.')).toBeVisible()
    await expect(theirs.getByText(body)).toHaveCount(0)
    await theirs.goto(`/t/${ticket.key}`)
    await expect(theirs.locator('[data-state="not-found"]')).toBeVisible()
    await expect(theirs.getByText(title)).toHaveCount(0)
  } finally {
    await outsider.close()
  }
})
