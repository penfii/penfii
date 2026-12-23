import { randomUUID } from 'node:crypto'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

const headers = { 'x-penfii-client': '1' }
const changed = 'Someone else changed the sharing. The latest settings are loaded; make your change again.'

test('a sharing dialog opened before somebody was removed does not put them back', async ({ browser, page, request, watchPage }) => {
  const memberEmail = process.env.E2E_EMAIL_MEMBER ?? 'mu-member@example.test'
  const member = await (await apiAs(request, memberEmail)).me()
  const second = await (await apiAs(request, accountB.email)).me()
  const admin = await apiAs(request, accountA.email)
  const first = await admin.me()
  const workspace = await admin.workspaceId()
  const created = await request.post(`/v1/workspaces/${workspace}/docs`, {
    headers,
    data: {
      title: `e2e-pfi256-${randomUUID().slice(0, 6)}`,
      visibility: 'RESTRICTED',
      participants: [{ userId: first.id, role: 'MANAGER' }, { userId: second.id, role: 'MANAGER' }, { userId: member.id, role: 'VIEWER' }],
    },
  })
  expect(created.status()).toBe(201)
  const doc = await created.json() as { id: string }
  const url = `/w/${workspace}/docs?doc=${doc.id}`

  await logIn(page, accountA.email)
  await page.goto(url)
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  const other = await context.newPage()
  watchPage(other)
  await logIn(other, accountB.email)
  await other.goto(url)

  const open = async (on: typeof page) => {
    await on.getByRole('button', { name: 'Sharing', exact: true }).click()
    const dialog = on.getByRole('dialog', { name: 'Document access' })
    await expect(dialog.getByLabel(`${member.displayName}: Role`)).toBeVisible()
    return dialog
  }
  const theirs = await open(other)
  const mine = await open(page)

  await mine.getByRole('button', { name: `Delete: ${member.displayName}` }).click()
  await mine.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(mine).toBeHidden()

  // B's dialog takes the new list over and says so; B's next change is made against it.
  await expect(theirs.getByText(changed)).toBeVisible()
  await expect(theirs.getByLabel(`${member.displayName}: Role`)).toHaveCount(0)
  await theirs.getByLabel(`${first.displayName}: Role`).selectOption('EDITOR')
  await theirs.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(theirs).toBeHidden()

  const people = await (await request.get(`/v1/docs/${doc.id}/participants`, { headers })).json() as Array<{ userId: string; role: string }>
  expect(people.map((p) => `${p.userId}:${p.role}`).sort()).toEqual([`${first.id}:EDITOR`, `${second.id}:MANAGER`].sort())
  await apiAs(request, memberEmail)
  expect((await request.get(`/v1/docs/${doc.id}`, { headers })).status()).toBe(404)
  await context.close()
})
