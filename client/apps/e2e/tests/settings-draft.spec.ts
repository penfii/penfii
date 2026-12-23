import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-252: what is typed in a settings form survives a save refused because someone saved first (here the same person in another
// tab), "apply my changes" lays only the typed values over theirs, and a save lost on the network can simply be tried again.

type Interval = { from: string; to: string }
type Stored = { calendar: { version: number; definition: { week: Record<string, Interval[]> } } }

async function storedDay(request: APIRequestContext, projectId: string, day: string): Promise<Interval[]> {
  const response = await request.get(`/v1/projects/${projectId}/calendar`, { headers: { 'x-penfii-client': '1' } })
  expect(response.ok(), await response.text()).toBe(true)
  return ((await response.json()) as Stored).calendar.definition.week[day] ?? []
}

/** Two tabs of one signed-in person on the same page. */
async function tabs(first: Page, watchPage: (page: Page) => void, url: string): Promise<[Page, Page]> {
  await logIn(first, accountA.email)
  const second = await first.context().newPage()
  watchPage(second)
  for (const page of [first, second]) {
    await page.goto(url)
    await expect(page.getByLabel('Mon From')).toBeVisible()
  }
  return [first, second]
}

/** Saves in `second` after `first` did: refused, then applied on the latest and saved again. */
async function saveBoth(first: Page, second: Page, firstButton: string) {
  await first.getByRole('button', { name: firstButton }).click()
  await expect(first.getByText('The calendar was saved.')).toBeVisible()
  await second.getByRole('button', { name: /^(Create|Save) calendar$/ }).click()
  const calendar = second.locator('.calendar-settings')
  await expect(calendar.getByRole('alert')).toContainText('Someone else saved first')
  await calendar.getByRole('button', { name: 'Apply my changes to the latest' }).click()
  await expect(calendar.getByText('Check them, then save', { exact: false })).toBeVisible()
  await second.getByRole('button', { name: 'Save calendar' }).click()
  await expect(second.getByText('The calendar was saved.')).toBeVisible()
}

test('two tabs that create and then edit the work calendar both keep their values', async ({ page, request, watchPage, allowProblem }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA draft ${randomUUID().slice(0, 4)}`)
  // The second save of each pair is refused on purpose.
  allowProblem(/409/)
  const [a, b] = await tabs(page, watchPage, `/w/${workspaceId}/projects/${project.id}/settings`)

  // No calendar yet: each tab changes one end of Monday in the proposal.
  await a.getByLabel('Mon From').fill('10:00')
  await b.getByLabel('Mon To').fill('17:00')
  await saveBoth(a, b, 'Create calendar')
  expect(await storedDay(request, project.id, 'mon')).toEqual([{ from: '10:00', to: '17:00' }])

  await a.reload()
  await b.reload()
  await expect(a.getByLabel('Tue From')).toBeVisible()
  await expect(b.getByLabel('Tue To')).toBeVisible()
  await a.getByLabel('Tue From').fill('10:30')
  await b.getByLabel('Tue To').fill('16:30')
  await saveBoth(a, b, 'Save calendar')
  expect(await storedDay(request, project.id, 'tue')).toEqual([{ from: '10:30', to: '16:30' }])
  await expect(b.getByLabel('Tue From')).toHaveValue('10:30')
})

test('a calendar save lost on the network keeps the input and succeeds when tried again', async ({ page, request, allowProblem }) => {
  // The first save is cut on purpose.
  allowProblem(/request failed: PUT .*\/calendar|Failed to load resource|access control checks|NetworkError/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA draft ${randomUUID().slice(0, 4)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/settings`)
  await page.getByLabel('Mon From').fill('08:15')
  let lost = 0
  await page.route(`**/v1/projects/${project.id}/calendar`, (route) => (route.request().method() === 'PUT' && lost++ === 0 ? route.abort('failed') : route.continue()))
  await page.getByRole('button', { name: 'Create calendar' }).click()
  await expect(page.locator('.calendar-settings').getByRole('alert')).toBeVisible()
  await expect(page.getByLabel('Mon From')).toHaveValue('08:15')
  await page.getByRole('button', { name: 'Create calendar' }).click()
  await expect(page.getByText('The calendar was saved.')).toBeVisible()
  expect((await storedDay(request, project.id, 'mon'))[0]?.from).toBe('08:15')
})
