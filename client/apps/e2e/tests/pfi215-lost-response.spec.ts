import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-215: the request to create a Sprint or a Milestone reaches the server and its answer is lost; one thing is made, not two.
// Since PFI-323 the dialog reads the plan after that: when the item is there it says so and closes, and nobody presses again.
// When the plan does not show it yet, the person submits the form again, with the same key.

/** Lets the first POST of `path` reach the server, and answers the browser that it failed. `keys`: that of every POST. */
async function loseTheFirstAnswer(page: Page, path: string, keys: string[], onSecond?: () => void) {
  await page.route((url) => url.pathname === path, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    keys.push(route.request().headers()['idempotency-key'] ?? '')
    if (keys.length > 1) {
      onSecond?.()
      return route.continue()
    }
    const answered = await route.fetch()
    expect(answered.status()).toBe(201)
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'db_unavailable', message: 'unavailable' }) })
  })
}

test('a Sprint and a Milestone whose answer is lost are made once, whether or not the form is submitted again', async ({ page, request, allowProblem }) => {
  allowProblem(/503/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA lost answer ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)

  const planPath = `/v1/projects/${project.id}/planning`
  type Plan = Record<'sprints' | 'milestones', Array<{ name: string }>>
  const readPlan = async () => (await (await request.get(planPath, { headers: { 'x-penfii-client': '1' } })).json()) as Plan

  for (const kind of [
    { open: 'Create a Sprint', name: 'Sprint name', path: `/v1/projects/${project.id}/sprints`, list: 'sprints' as const },
    { open: 'Create a Milestone', name: 'Milestone name', path: `/v1/projects/${project.id}/milestones`, list: 'milestones' as const },
  ]) {
    const names = async () => (await readPlan())[kind.list].map((item) => item.name).sort()
    if (kind.list === 'milestones') await page.getByRole('tab', { name: 'Milestones' }).click()
    const dialog = page.getByRole('dialog', { name: kind.open })
    const submit = dialog.getByRole('button', { name: 'Create', exact: true })

    // The plan shows it: said, closed by itself, and asked for once.
    const shown = `a shown ${kind.list}`
    const keys: string[] = []
    await loseTheFirstAnswer(page, kind.path, keys)
    await page.getByRole('button', { name: kind.open }).click()
    // The fields of the form have their names for assistive technology (PFI-215, 215-4).
    await expect(dialog.getByRole('textbox', { name: kind.name })).toBeVisible()
    if (kind.list === 'milestones') await expect(dialog.getByLabel('Target date')).toHaveAccessibleName('Target date')
    await dialog.getByRole('textbox', { name: kind.name }).fill(shown)
    await submit.click()
    await expect(page.getByText(`Created '${shown}'.`)).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(keys).toHaveLength(1)
    expect(await names()).toEqual([shown])
    await page.unrouteAll({ behavior: 'wait' })

    // The plan does not show it yet: the page gets the plan as it was until the form is submitted again.
    const again = `b again ${kind.list}`
    const pressed: string[] = []
    let held: Plan | null = await readPlan()
    await page.route((url) => url.pathname === planPath, (route) => (held ? route.fulfill({ json: held }) : route.continue()))
    await loseTheFirstAnswer(page, kind.path, pressed, () => { held = null })
    await page.getByRole('button', { name: kind.open }).click()
    await dialog.getByRole('textbox', { name: kind.name }).fill(again)
    await submit.click()
    await expect(dialog.getByRole('alert')).toHaveText('No answer came back. You can press again: it will not be done twice.')
    await expect(submit).toBeEnabled()
    // It is made already; the second press must not make another one.
    expect(await names()).toEqual([shown, again])
    await submit.click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(pressed).toHaveLength(2)
    expect(pressed[0]).not.toBe('')
    expect(pressed[1]).toBe(pressed[0])
    expect(await names()).toEqual([shown, again])
    await page.unrouteAll({ behavior: 'wait' })
  }
})

for (const locale of ['ko-KR', 'en-US']) {
  test(`a Ticket whose answer is lost is not said to have failed, and pressing again makes no second one (${locale}, a phone)`, async ({ page, request, allowProblem }) => {
    allowProblem(/503/)
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const project = await owner.createProject(workspaceId, `QA lost ticket ${randomUUID().slice(0, 6)}`)
    await logIn(page, accountA.email)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate((language) => localStorage.setItem('penfii.locale', language), locale)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
    const keys: string[] = []
    await loseTheFirstAnswer(page, `/v1/projects/${project.id}/tickets`, keys)
    await page.locator('.create-ticket').click()
    // The opened Ticket has a title field too: only the form of the new one is meant.
    const form = page.locator('.create-panel')
    const title = form.getByRole('textbox', { name: /^(Title|제목)/ })
    await title.fill('made once')
    const submit = form.getByRole('button', { name: /^(Create|만들기)$/ })
    await submit.click()
    const said = form.getByRole('alert').filter({ hasText: /No answer came back|답을 받지 못해/ })
    await expect(said).toBeVisible()
    await expect(title).toHaveValue('made once')
    // Short enough to be read above the button: three lines.
    const lines = await said.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      return new Set([...range.getClientRects()].map((box) => Math.round(box.top))).size
    })
    expect(lines).toBeLessThanOrEqual(3)
    await submit.click()
    await expect(form).toHaveCount(0)
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
    const board = (await (await request.get(`/v1/projects/${project.id}/board`, { headers: { 'x-penfii-client': '1' } })).json()) as { columns: Array<{ tickets: Array<{ title: string }> }> }
    expect(board.columns.flatMap((column) => column.tickets).map((ticket) => ticket.title)).toEqual(['made once'])
  })
}
