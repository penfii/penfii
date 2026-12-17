import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-106: the short form of the shared Markdown editor in the remaining text fields. Each field is read where it is, edited in
// place (one line that grows, Format on demand), saved as the Markdown the writer wrote, and read again by the shared Renderer.

const HEADERS = { 'x-penfii-client': '1' }
const SIZES = [{ name: 'desktop', width: 1280, height: 800 }, { name: '390', width: 390, height: 844 }, { name: '320', width: 320, height: 640 }]

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

/** The real editor of the short field (not the read-only box shown while it loads). */
const editorIn = (scope: Page | ReturnType<Page['locator']>) => scope.locator('.short-markdown-field textarea.md-textarea')

async function noPageOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow, 'the page does not scroll sideways').toBeLessThanOrEqual(0)
}

for (const size of SIZES) {
  test.describe(`at ${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } })

    test('a Team description is written as Markdown, saved as written and read by the shared Renderer', async ({ page, request }) => {
      const owner = await apiAs(request, accountA.email)
      const workspaceId = await owner.workspaceId()
      const me = await owner.me()
      const tag = randomUUID().slice(0, 6)
      const team = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/teams`, { name: `QA short team ${tag}`, members: [{ userId: me.id, role: 'MANAGER' }] })
      await logIn(page, accountA.email)
      await page.goto(`/w/${workspaceId}/directory/teams/${team.id}`)
      const form = page.locator('.team-info-form')
      const box = editorIn(form)
      await expect(box).toBeVisible()
      // One line to start with, like the chat composer.
      const oneLine = (await box.boundingBox())!.height
      await box.fill('We build the **platform**')
      await box.press('Shift+Enter')
      await box.pressSequentially('- one')
      await box.press('Enter')
      await box.pressSequentially('two')
      await expect.poll(async () => (await box.boundingBox())!.height, 'it grows with the text').toBeGreaterThan(oneLine)
      await noPageOverflow(page)
      await form.getByRole('button', { name: 'Save', exact: true }).click()
      // The short field has its own status for the count (PFI-118); the form's is the one that says Saved.
      await expect(form.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
      await page.reload()
      await expect(page.locator('.team-description strong')).toHaveText('platform')
      await expect(page.locator('.team-description li')).toHaveCount(2)
      await noPageOverflow(page)
    })

    test('a channel description is read in the channel settings and edited in place by a manager', async ({ page, request }) => {
      const owner = await apiAs(request, accountA.email)
      const workspaceId = await owner.workspaceId()
      const channel = await owner.createChannel(workspaceId, `short-${randomUUID().slice(0, 6)}`)
      await logIn(page, accountA.email)
      await page.goto(`/w/${workspaceId}/c/${channel.conversationId}?settings=1`)
      const panel = page.getByRole('dialog', { name: 'Channel settings' })
      await expect(panel.getByText('No description yet.')).toBeVisible()
      await panel.getByRole('button', { name: 'Edit description', exact: true }).click()
      await editorIn(panel).fill('Where **ops** talk')
      await panel.getByRole('button', { name: 'Save', exact: true }).click()
      // The description's own view: the archive and trash confirmations of the lifecycle section are closed dialogs inside this
      // one, and their emphasised lines are in the page too.
      await expect(panel.locator('.short-markdown-view strong')).toHaveText('ops')
      await page.reload()
      await expect(page.getByRole('dialog', { name: 'Channel settings' }).locator('.short-markdown-view strong')).toHaveText('ops')
      await noPageOverflow(page)
    })

    test('a Sprint goal and a Milestone description are read and edited in the plan', async ({ page, request }) => {
      const owner = await apiAs(request, accountA.email)
      const workspaceId = await owner.workspaceId()
      const tag = randomUUID().slice(0, 6)
      const project = await owner.createProject(workspaceId, `QA short plan ${tag}`)
      await owner.createSprint(project.id, `Sprint ${tag}`, '2026-12-14', '2026-12-25')
      await owner.createMilestone(project.id, `Launch ${tag}`)
      await logIn(page, accountA.email)
      await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
      await expect(page.getByText('No goal yet.')).toBeVisible()
      await page.getByRole('button', { name: 'Edit goal', exact: true }).click()
      await editorIn(page).fill('Ship the **login**')
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(page.locator('.short-markdown-view strong')).toHaveText('login')
      await page.reload()
      await expect(page.locator('.short-markdown-view strong')).toHaveText('login')

      await page.getByRole('tab', { name: 'Milestones' }).click()
      await expect(page.getByText('No description yet.')).toBeVisible()
      await page.getByRole('button', { name: 'Edit description', exact: true }).click()
      await editorIn(page).fill('Public *beta*')
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(page.locator('.short-markdown-view em')).toHaveText('beta')
      await page.reload()
      await page.getByRole('tab', { name: 'Milestones' }).click()
      await expect(page.locator('.short-markdown-view em')).toHaveText('beta')
      await noPageOverflow(page)
    })
  })
}

test('a status change that needs a reason takes it in the short field, keeps the move atomic and shows the reason in Activity', async ({ page, request, allowProblem }) => {
  // The first move is tried as it is and answered 422 (a reason is needed); that is the behaviour under test.
  allowProblem(/422/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `QA short reason ${tag}`)
  const workflow = await call<{ version: number; states: Array<{ id: string; category: string }> }>(request, 'GET', `/v1/projects/${project.id}/workflow`)
  const stateOf = (category: string) => workflow.states.find((state) => state.category === category)!.id
  await call(request, 'POST', `/v1/projects/${project.id}/workflow/apply`, {
    mode: 'FLEXIBLE',
    expectedWorkflowVersion: workflow.version,
    acknowledgedWarnings: ['restriction_added', 'mode_tightened', 'transitions_removed', 'states_without_exit', 'mode_loosened', 'restriction_removed'],
    transitions: [{ name: 'Start with a reason', fromStatusId: stateOf('NOT_STARTED'), toStatusId: stateOf('IN_PROGRESS'), rules: [{ kind: 'INPUT', fields: [], reason: true }] }],
  })
  const ticket = await owner.createTicket(project.id, `${tag} reason ticket`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
  await page.getByRole('region', { name: 'Todo' }).getByText(`${tag} reason ticket`).dragTo(page.getByRole('region', { name: 'In Progress' }))
  const dialog = page.getByRole('dialog')
  const change = dialog.getByRole('button', { name: 'Change' })
  const box = editorIn(dialog)
  await expect(box).toBeVisible()
  await expect(change).toBeDisabled()
  await box.fill('x'.repeat(501))
  await expect(dialog.locator('.short-count')).toHaveText('501 of 500 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')
  await expect(change).toBeDisabled()
  expect((await owner.ticket(ticket.id)).revisionNo, 'nothing was written while the reason was missing or too long').toBe(ticket.revisionNo)
  await box.fill('waiting for **legal**')
  await change.click()
  await expect(dialog).toBeHidden()
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  await page.getByRole('tab', { name: 'Activity' }).click()
  await expect(page.locator('[data-activity-reason] strong')).toHaveText('legal')
})
