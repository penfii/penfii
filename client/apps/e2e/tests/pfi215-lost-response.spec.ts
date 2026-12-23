import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-215: the request to create a Sprint or a Milestone reaches the server and its answer is lost. The person submits the
// form again; one thing is made, not two.

/** Lets the first POST of `path` reach the server, and answers the browser that it failed. */
async function loseTheFirstAnswer(page: Page, path: string) {
  let lost = false
  await page.route((url) => url.pathname === path, async (route) => {
    if (route.request().method() !== 'POST' || lost) return route.continue()
    lost = true
    const answered = await route.fetch()
    expect(answered.status()).toBe(201)
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'db_unavailable', message: 'unavailable' }) })
  })
}

test('a Sprint and a Milestone submitted again after a lost answer are made once', async ({ page, request, allowProblem }) => {
  allowProblem(/503/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA lost answer ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)

  for (const kind of [
    { open: 'Create a Sprint', name: 'Sprint name', path: `/v1/projects/${project.id}/sprints`, list: 'sprints' as const },
    { open: 'Create a Milestone', name: 'Milestone name', path: `/v1/projects/${project.id}/milestones`, list: 'milestones' as const },
  ]) {
    if (kind.list === 'milestones') await page.getByRole('tab', { name: 'Milestones' }).click()
    await loseTheFirstAnswer(page, kind.path)
    await page.getByRole('button', { name: kind.open }).click()
    const dialog = page.getByRole('dialog', { name: kind.open })
    // The fields of the form have their names for assistive technology (PFI-215, 215-4).
    await expect(dialog.getByRole('textbox', { name: kind.name })).toBeVisible()
    if (kind.list === 'milestones') await expect(dialog.getByLabel('Target date')).toHaveAccessibleName('Target date')
    await dialog.getByRole('textbox', { name: kind.name }).fill(`made once ${kind.list}`)
    const submit = dialog.getByRole('button', { name: 'Create', exact: true })
    const failed = page.waitForResponse((response) => response.status() === 503)
    await submit.click()
    await failed
    await expect(submit).toBeEnabled()
    await submit.click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const planning = (await (await request.get(`/v1/projects/${project.id}/planning`, { headers: { 'x-penfii-client': '1' } })).json()) as Record<'sprints' | 'milestones', Array<{ name: string }>>
    expect(planning[kind.list].map((item) => item.name)).toEqual([`made once ${kind.list}`])
    await page.unroute((url) => url.pathname === kind.path)
  }
})
