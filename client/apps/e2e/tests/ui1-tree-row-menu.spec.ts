import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-1-R-14: the row's buttons lay over the name, and a click on the middle of a nested name started a subpage.
test('a click on the middle of a nested name opens the page, and its actions are in one menu', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const create = async (title: string, parentId?: string) => {
    const response = await request.post(`/v1/workspaces/${workspaceId}/docs`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { title, visibility: 'WORKSPACE', parentId } })
    expect(response.ok(), await response.text()).toBe(true)
    return ((await response.json()) as { id: string }).id
  }
  const root = await create(`r ${tag}`)
  const child = await create(`c ${tag}`, root)
  const leaf = await create(`leaf ${tag}`, child)

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${root}`)
  const tree = page.getByRole('navigation', { name: 'Document list' })
  for (const title of [`r ${tag}`, `c ${tag}`]) await tree.getByRole('button', { name: `Expand: ${title}` }).click()
  const name = tree.getByRole('link', { name: `leaf ${tag}` })
  // A click goes to the middle of the element: it fails if anything lies over that point.
  await name.click()
  await expect(page).toHaveURL(new RegExp(`doc=${leaf}`))

  const more = page.getByRole('button', { name: `More actions: leaf ${tag}` })
  await name.hover()
  await more.click()
  await expect(page.getByRole('menuitem')).toHaveText(['Add subpage', 'Move', 'Send to trash'])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(more).toBeFocused()
})
