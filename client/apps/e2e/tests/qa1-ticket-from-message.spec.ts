import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// CA-18, L16-L18: a Ticket made from a message. The Project step has its button in a padded footer, the toast stays clear
// of the composer, the thread notice is a Ticket reference (a chip, no address), and the description quotes the message.

test('a Ticket made from a message quotes it, and the thread gets a Ticket chip instead of an address', async ({ page, request }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const suffix = randomUUID().slice(0, 8)
  const project = await api.createProject(workspaceId, `e2e origin ${suffix}`)
  const channel = await api.createChannel(workspaceId, `e2e-origin-${suffix}`)
  const title = `Check the deploy ${suffix}`
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'content-type': 'application/json', 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: title, threadRootId: null, replyToId: null },
  })
  expect(sent.ok()).toBe(true)
  const original = (await sent.json()) as { id: string }

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const message = page.locator(`.message[data-message-id="${original.id}"]`)
  await message.hover()
  await message.getByRole('button', { name: 'Message actions' }).click()
  await page.getByRole('menuitem', { name: 'Create work' }).click()
  const create = page.getByRole('complementary', { name: 'Create ticket' })
  await create.getByLabel('Choose the Project for the Ticket').selectOption(project.id)

  // L16: the button sits in the footer, inset from the panel's edges.
  const next = create.getByRole('button', { name: 'Continue' })
  await expect(create.locator('.create-footer').getByRole('button', { name: 'Continue' })).toBeVisible()
  const [panel, button] = [await create.boundingBox(), await next.boundingBox()]
  expect((button?.x ?? 0) - (panel?.x ?? 0)).toBeGreaterThanOrEqual(12)
  expect((panel?.y ?? 0) + (panel?.height ?? 0) - ((button?.y ?? 0) + (button?.height ?? 0))).toBeGreaterThanOrEqual(8)
  await next.click()

  await expect(create.getByLabel('Title *')).toHaveValue(title)
  await create.getByRole('button', { name: 'Create', exact: true }).click()

  // L18: the toast does not cover the composer.
  const toast = page.locator('.notice').filter({ hasText: 'Created' })
  await expect(toast).toBeVisible()
  const notice = await toast.boundingBox()
  for (const composer of await page.locator('.composer').all()) {
    const box = await composer.boundingBox()
    if (!box || !notice) continue
    const apart = notice.y + notice.height <= box.y || notice.x + notice.width <= box.x || box.x + box.width <= notice.x
    expect(apart).toBe(true)
  }

  // CA-18: the description quotes the message.
  const ticket = (await api.board(project.id)).columns.flatMap(({ tickets }) => tickets).find((item) => item.title === title)
  expect(ticket).toBeDefined()
  expect((await api.ticket(ticket!.id)).descriptionMd).toBe(`> ${title}`)

  // L17: the thread notice is a chip with the Ticket's title, and no address is written out.
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}/t/${original.id}`)
  const notes = page.locator('.message').filter({ hasText: 'A work Ticket was created from this conversation.' })
  await expect(notes).toHaveCount(1)
  await expect(notes.locator('a.link-chip-ticket')).toContainText(title)
  await expect(notes).not.toContainText('panel=ticket')
})
