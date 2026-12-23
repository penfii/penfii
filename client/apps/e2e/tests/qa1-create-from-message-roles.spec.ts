import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// Item 7 (phone pass): a message's "Create work" never offers a Project the person may not create in, and a person who
// is not in the channel gets the Ticket with a plain sentence, not a failure with Retry.

const HEADERS = { 'content-type': 'application/json', 'x-penfii-client': '1' }

test('a viewer is not offered a Project to create in; an editor who is not in the channel gets the Ticket and a sentence', async ({ page, request }) => {
  test.slow()
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const tag = randomUUID().slice(0, 5)
  const editorProject = `e2e-edit-${tag}`
  const viewerProject = `e2e-view-${tag}`
  const editable = await owner.createProject(workspace, editorProject)
  const readonly = await owner.createProject(workspace, viewerProject)
  const channel = await owner.createChannel(workspace, `e2e-roles-${tag}`, 'PUBLIC')
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd: `role message ${tag}`, threadRootId: null, replyToId: null } })
  expect(sent.ok()).toBe(true)
  const person = await owner.newPerson(workspace, 'qa-roles')
  const personId = (await (await apiAs(request, person.email)).me()).id
  await apiAs(request, accountA.email)
  for (const [project, role] of [[editable.id, 'EDITOR'], [readonly.id, 'VIEWER']] as const) {
    const granted = await request.put(`/v1/projects/${project}/grants/${personId}`, { headers: HEADERS, data: { role } })
    expect(granted.status()).toBe(204)
  }
  await logIn(page, person.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  const message = page.locator('.message', { hasText: `role message ${tag}` })
  // The unread mark goes when the message is read, and the list moves up by its height (PFI-242).
  await expect(page.locator('.unread-flag')).toHaveCount(0)
  await message.hover()
  await message.getByRole('button', { name: 'Message actions' }).click()
  await page.getByRole('menuitem', { name: 'Create work' }).click()
  const picker = page.locator('.create-form select')
  await expect(picker.getByRole('option', { name: `${viewerProject} (view only)` })).toBeDisabled()
  await expect(picker.getByRole('option', { name: editorProject, exact: true })).toBeEnabled()
  await picker.selectOption({ label: editorProject })
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByLabel('Title').first().fill(`e2e from message ${tag}`)
  await page.getByRole('button', { name: /^Create/ }).last().click()
  // Not in the channel: the Ticket is made and the sentence says why the thread was not told; there is no Retry.
  await expect(page.getByText(/You are not in this channel, so its thread was not told/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
})
