import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-2 R-1: at 1440 the Team roster was wider than its card; its checkbox column took the room meant for a name and the
// "Workspace role" and "Remove" columns were cut off.
test('the Team roster fits the settings window in English', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const member = await api.newPerson(workspaceId, 'roster-with-a-long-label')
  const owner = await api.me()
  const team = `E2E roster ${randomUUID().slice(0, 6)}`
  const people = await (await request.get(`/v1/workspaces/${workspaceId}/people`)).json() as { items?: Array<{ userId: string; displayName: string }> } | Array<{ userId: string; displayName: string }>
  const personId = (Array.isArray(people) ? people : people.items!).find((person) => person.displayName === member.name)!.userId
  const createTeam = async (name: string, members: Array<{ userId: string; role: string }>) => {
    const created = await request.post(`/v1/workspaces/${workspaceId}/teams`, {
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
      data: { name, description: null, members },
    })
    expect(created.ok(), await created.text()).toBe(true)
    return await created.json() as { id: string }
  }
  const { id } = await createTeam(team, [{ userId: owner.id, role: 'MANAGER' }, { userId: personId, role: 'MEMBER' }])
  // Another Team of the person whose name has a word wider than its column: the word breaks, the table keeps to its card.
  await createTeam(`E2E ${'Wide'.repeat(8)} ${randomUUID().slice(0, 6)}`, [{ userId: personId, role: 'MANAGER' }])
  await page.setViewportSize({ width: 1440, height: 900 })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/settings/admin/teams`)
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox', { name: 'Team' }).selectOption({ label: team })
  await expect(dialog.getByRole('button', { name: `Remove ${member.name}` })).toBeVisible()
  const overflow = await dialog.locator('.admin-table-wrap').evaluate((box) => box.scrollWidth - box.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
  // The names may break, not shrink to a letter a line.
  const names = await dialog.locator('.team-roster .cell-names').evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width))
  expect(names).toHaveLength(4)
  expect(Math.min(...names)).toBeGreaterThanOrEqual(90)

  // UI-2 R-2: on the Team's own page the card's gap and the texts' own margins added up.
  await page.goto(`/w/${workspaceId}/directory/teams/${id}`)
  const card = page.locator('section.team-members')
  const heading = (await card.locator('h4').boundingBox())!
  const note = (await card.locator('p.hint').first().boundingBox())!
  expect.soft(note.y - (heading.y + heading.height), 'one gap under the heading').toBeLessThanOrEqual(16)

  // UI-2 R-3: the same grid stretched Archive across its card.
  const archive = page.getByRole('button', { name: 'Archive', exact: true })
  expect.soft((await archive.boundingBox())!.width, 'Archive is as wide as its words').toBeLessThan(200)
})

// Each person's row offers the Teams to add them to, and a select is as wide as its longest option.
test('a long word in a Team\'s name does not make the people pages scroll sideways on a phone', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const member = await api.newPerson(workspaceId, 'long-team')
  const word = 'Wide'.repeat(10)
  const created = await request.post(`/v1/workspaces/${workspaceId}/teams`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { name: `E2E ${word} ${randomUUID().slice(0, 6)}`, description: null, members: [{ userId: (await api.me()).id, role: 'MANAGER' }] },
  })
  expect(created.ok(), await created.text()).toBe(true)
  await page.setViewportSize({ width: 320, height: 700 })
  await logIn(page, accountA.email)
  for (const path of ['directory', 'directory/members']) {
    await page.goto(`/w/${workspaceId}/${path}`)
    await expect(page.locator('.teams-page').getByText(member.name).first()).toBeVisible()
    await expect(page.locator('.teams-page').getByText(word).first()).toBeAttached()
    const tooWide = await page.locator('.teams-page').evaluate((scroller) => {
      const edge = scroller.getBoundingClientRect().left + scroller.clientWidth + 1
      return [...new Set([...scroller.querySelectorAll('*')].filter((element) => element.getBoundingClientRect().right > edge)
        .map((element) => `${element.tagName.toLowerCase()}.${element.className} ${Math.round(element.getBoundingClientRect().right - edge)}`))].slice(0, 12)
    })
    expect(tooWide, path).toEqual([])
  }
})
