import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// Deleting a Sprint or a Milestone from the plan (PFI-190, PFI-191) in the real app: an unused or planned Sprint and a
// canceled Milestone can be deleted after a look at what is linked; their Tickets stay; a Sprint that ran, an active one
// and a Milestone that is not canceled are refused, with the reason on the screen and the same refusal from the server.
// Everything here is made for the test (`e2e-plandel-*`) in its own Project.
const HEADERS = { 'x-penfii-client': '1' }

async function call<T = void>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<{ status: number; body: T }> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  return { status: response.status(), body: (text ? JSON.parse(text) : undefined) as T }
}

type Planning = { sprints: Array<{ id: string; name: string; state: string; version: number }>; milestones: Array<{ id: string; name: string; state: string; version: number }> }
type Ticket = { id: string; title: string; sprint?: { id: string } | null; milestones?: Array<{ id: string }> }

test.describe('Deleting from the plan', () => {
  async function setup(request: APIRequestContext) {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const tag = `e2e-plandel-${randomUUID().slice(0, 6)}`
    const project = await api.createProject(workspaceId, tag)
    const plan = async () => (await call<Planning>(request, 'GET', `/v1/projects/${project.id}/planning`)).body
    const ticket = async (id: string) => (await call<Ticket>(request, 'GET', `/v1/tickets/${id}`)).body
    return { api, workspaceId, tag, project, plan, ticket }
  }

  test('an unused planned Sprint is deleted after its preview, and the Tickets it held stay', async ({ page, request }) => {
    const { api, workspaceId, tag, project, plan, ticket } = await setup(request)
    const unused = await api.createSprint(project.id, `${tag} unused`, '2027-03-01', '2027-03-14')
    const held = await api.createSprint(project.id, `${tag} held`, '2027-03-15', '2027-03-28')
    const work = await api.createTicket(project.id, `${tag} work`)
    expect((await call(request, 'POST', `/v1/tickets/${work.id}/commands/assign-sprint`, { sprintId: held.id })).status).toBe(200)

    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
    const unusedCard = page.locator('article', { hasText: `${tag} unused` })
    await unusedCard.getByRole('button', { name: 'Delete…' }).click()
    const dialog = page.getByRole('dialog', { name: `Delete '${tag} unused'?` })
    await expect(dialog.getByText('0 linked tickets')).toBeVisible()
    await expect(dialog.getByText('This item cannot be restored. Tickets and their statuses are kept.')).toBeVisible()
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(page.getByText(`Deleted '${tag} unused'.`)).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('article', { hasText: `${tag} unused` })).toHaveCount(0)
    expect((await plan()).sprints.map((sprint) => sprint.id)).not.toContain(unused.id)

    // A planned Sprint with a Ticket: the preview counts it, there is nowhere else to move it, and the Ticket stays, with no Sprint.
    await page.locator('article', { hasText: `${tag} held` }).getByRole('button', { name: 'Delete…' }).click()
    const second = page.getByRole('dialog', { name: `Delete '${tag} held'?` })
    await expect(second.getByText('1 linked tickets')).toBeVisible()
    await expect(second.getByText('Done 0 · Canceled 0 · Unfinished 1')).toBeVisible()
    // No other open Sprint to move them to: the choice is not offered, the Tickets go to the backlog.
    await expect(second.getByRole('radio')).toHaveCount(0)
    await second.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(page.getByText(`Deleted '${tag} held'.`)).toBeVisible()
    await expect(page.locator('article', { hasText: `${tag} held` })).toHaveCount(0)
    const kept = await ticket(work.id)
    expect(kept.title).toBe(`${tag} work`)
    expect(kept.sprint ?? null).toBeNull()
    expect((await call(request, 'GET', `/v1/sprints/${held.id}/delete-preview`)).status).toBe(404)
  })

  test('a canceled Milestone is deleted and its Tickets stay; an open or reached one is refused with its reason', async ({ page, request }) => {
    const { api, workspaceId, tag, project, plan, ticket } = await setup(request)
    const dropped = await api.createMilestone(project.id, `${tag} dropped`)
    const open = await api.createMilestone(project.id, `${tag} open`)
    const work = await api.createTicket(project.id, `${tag} linked`)
    expect((await call(request, 'POST', `/v1/tickets/${work.id}/commands/set-milestones`, { milestoneIds: [dropped.id] })).status).toBe(200)
    expect((await call(request, 'PATCH', `/v1/milestones/${dropped.id}`, { expectedVersion: dropped.version, state: 'CANCELED' })).status).toBe(200)

    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
    await page.getByRole('tab', { name: 'Milestones' }).click()
    const openCard = page.locator('article', { hasText: `${tag} open` })
    await expect(openCard.getByRole('button', { name: 'Delete…' })).toBeDisabled()
    await expect(openCard.getByText('Cancel this milestone first.')).toBeVisible()
    // The server says the same to a client that does not look at the button.
    const refused = await call<{ code: string }>(request, 'DELETE', `/v1/milestones/${open.id}`, { expectedVersion: open.version })
    expect(refused.status).toBe(409)

    await page.locator('article', { hasText: `${tag} dropped` }).getByRole('button', { name: 'Delete…' }).click()
    const dialog = page.getByRole('dialog', { name: `Delete '${tag} dropped'?` })
    await expect(dialog.getByText('1 linked tickets')).toBeVisible()
    await expect(dialog.getByRole('radio', { name: 'Remove the links' })).toBeChecked()
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(page.getByText(`Deleted '${tag} dropped'.`)).toBeVisible()
    await expect(page.locator('article', { hasText: `${tag} dropped` })).toHaveCount(0)
    expect((await plan()).milestones.map((milestone) => milestone.id)).toEqual([open.id])
    const kept = await ticket(work.id)
    expect(kept.title).toBe(`${tag} linked`)
    expect(kept.milestones ?? []).toEqual([])
  })

  test('a Sprint that ran cannot be deleted: the button is off, the screen says why, and the server refuses', async ({ page, request }) => {
    const { api, workspaceId, tag, project, plan } = await setup(request)
    const ran = await api.createSprint(project.id, `${tag} ran`, '2027-02-01', '2027-02-14')
    const started = await api.sprintCommand(ran.id, 'start', ran.version)
    // An active Sprint is refused too, with its own reason.
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
    const card = page.locator('article', { hasText: `${tag} ran` })
    await expect(card.getByRole('button', { name: 'Delete…' })).toBeDisabled()
    await expect(card.getByText('Complete or cancel this sprint first.')).toBeVisible()

    const completed = await api.sprintCommand(ran.id, 'complete', started.version)
    await page.reload()
    const after = page.locator('article', { hasText: `${tag} ran` })
    await expect(after.getByRole('button', { name: 'Delete…' })).toBeDisabled()
    await expect(after.getByText('A completed sprint cannot be deleted.')).toBeVisible()
    const refused = await call<{ code: string }>(request, 'DELETE', `/v1/sprints/${ran.id}`, { expectedVersion: completed.version })
    expect(refused.status).toBe(409)
    expect(refused.body.code).toBe('invalid_sprint_state')
    expect((await plan()).sprints.find((sprint) => sprint.id === ran.id)?.state).toBe('COMPLETED')
  })

  test('a link to a Sprint that was deleted says so and goes back to the plan', async ({ page, request }) => {
    const { api, workspaceId, tag, project } = await setup(request)
    const gone = await api.createSprint(project.id, `${tag} gone`, '2027-04-01', '2027-04-14')
    expect((await call(request, 'DELETE', `/v1/sprints/${gone.id}`, { expectedVersion: gone.version })).status).toBe(204)

    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?sprint=${gone.id}`)
    await expect(page.getByText('This sprint is no longer available in the plan.')).toBeVisible()
    await page.getByRole('link', { name: 'View planning' }).click()
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/planning$`))
    await expect(page.getByRole('tab', { name: 'Sprints' })).toBeVisible()
  })
})
