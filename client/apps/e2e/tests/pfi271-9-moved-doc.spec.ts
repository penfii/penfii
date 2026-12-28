import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, call, deviceOf } from '../support/api'
import { userSocketReady } from '../support/multiUser'

// PFI-271 scenario 9 (PFI-274 + 276): a Doc is moved after a comment on it mentioned somebody. Their open tree follows
// without a reload, the Inbox item opens that comment where the Doc is now, and without access the Doc cannot be opened.

test('a mention in the comment of a Doc that was moved', async ({ page, context, request, allowProblem }) => {
  allowProblem(/status of 40[34]/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const ownerId = (await owner.me()).id
  const person = await owner.newPerson(workspaceId, 'moved')
  const theirs = await deviceOf(person.email)
  const personId = (await call<{ id: string }>(theirs, 'GET', '/v1/me')).id
  const tag = randomUUID().slice(0, 6)
  const make = (title: string, extra: Record<string, unknown> = {}) =>
    call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `${title} ${tag}`, visibility: 'WORKSPACE', ...extra })
  const from = await make('From')
  const to = await make('To')
  const doc = await make('Travelling', {
    parentId: from.id, visibility: 'RESTRICTED', contentMd: 'body',
    participants: [{ userId: ownerId, role: 'MANAGER' }, { userId: personId, role: 'EDITOR' }],
  })

  await logIn(page, person.email)
  const tree = page.locator('.doc-tree')
  const row = (title: string) => tree.getByRole('link', { name: new RegExp(`${title} ${tag}`) })
  const ready = userSocketReady(page)
  await page.goto(`/w/${workspaceId}/docs`)
  await ready
  await tree.getByRole('button', { name: new RegExp(`From ${tag}`) }).first().click()
  await expect(row('Travelling')).toBeVisible()

  const said = `look at this ${tag}`
  await call(request, 'POST', `/v1/docs/${doc.id}/comments`, { bodyMd: `[Person](penfii:user/${personId}) ${said}` })
  await call(request, 'POST', `/v1/docs/${doc.id}/move`, { parentId: to.id })
  await expect(row('Travelling')).toHaveCount(0)
  await tree.getByRole('button', { name: new RegExp(`To ${tag}`) }).first().click()
  await expect(row('Travelling')).toBeVisible()

  const inbox = await context.newPage()
  await inbox.goto(`/w/${workspaceId}/inbox`)
  await inbox.getByRole('main').getByText(`Travelling ${tag}`).first().click()
  await expect(inbox).toHaveURL(new RegExp(`doc=${doc.id}&comment=`))
  await expect(inbox.getByText(said).first()).toBeVisible()

  await call(request, 'PUT', `/v1/docs/${doc.id}/participants`, { participants: [{ userId: ownerId, role: 'MANAGER' }] })
  await expect(inbox.getByText('This page cannot be opened')).toBeVisible()
  await expect(inbox.getByText(said)).toHaveCount(0)
  await expect(row('Travelling')).toHaveCount(0)
  await theirs.dispose()
})
