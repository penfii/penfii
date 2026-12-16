import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { APIRequestContext, Page, TestInfo } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { evidencePath } from '../support/evidence'

// PFI-106: the short Markdown fields in Light and Dark, at 100% and at 200% zoom (a half-width window shows the page as it looks at
// 200%): each field opens, is editable, does not scroll sideways, and is shot into the run's attachments as evidence.

const HEADERS = { 'x-penfii-client': '1' }
const VIEWS = [
  { scheme: 'light', zoom: '100', width: 1280, height: 800 },
  { scheme: 'dark', zoom: '100', width: 1280, height: 800 },
  { scheme: 'light', zoom: '200', width: 640, height: 400 },
  { scheme: 'dark', zoom: '200', width: 640, height: 400 },
] as const

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

async function shoot(page: Page, info: TestInfo, field: string, view: (typeof VIEWS)[number]) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow, `${field} ${view.scheme} ${view.zoom}%: the page does not scroll sideways`).toBeLessThanOrEqual(0)
  const body = await page.screenshot()
  const name = `${field}-${view.scheme}-${view.zoom}.png`
  await info.attach(name, { body, contentType: 'image/png' })
  // Kept in the run's evidence folder so a review can look at them: attachments of a passing test are not kept.
  writeFileSync(evidencePath(info, name), body)
}

for (const view of VIEWS) {
  test.describe(`${view.scheme} at ${view.zoom}%`, () => {
    test.use({ viewport: { width: view.width, height: view.height }, colorScheme: view.scheme })

    test('Team, channel, Sprint goal, reason dialog and automation text', async ({ page, request, allowProblem }, info) => {
      allowProblem(/422/)
      const owner = await apiAs(request, accountA.email)
      const workspaceId = await owner.workspaceId()
      const me = await owner.me()
      const tag = randomUUID().slice(0, 6)
      const text = 'We build the **platform**\n\n- one\n- two'
      await logIn(page, accountA.email)

      const team = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/teams`, { name: `QA views team ${tag}`, description: text, members: [{ userId: me.id, role: 'MANAGER' }] })
      await page.goto(`/w/${workspaceId}/directory/teams/${team.id}`)
      await expect(page.locator('.team-info-form .short-markdown-field textarea.md-textarea')).toBeVisible()
      await page.locator('.team-info-form').scrollIntoViewIfNeeded()
      await shoot(page, info, 'team', view)

      const channel = await owner.createChannel(workspaceId, `views-${tag}`)
      await call(request, 'PATCH', `/v1/channels/${channel.id}`, { description: 'Where **ops** talk' })
      await page.goto(`/w/${workspaceId}/c/${channel.conversationId}?settings=1`)
      const panel = page.getByRole('dialog', { name: 'Channel settings' })
      await panel.getByRole('button', { name: 'Edit description', exact: true }).click()
      await expect(panel.locator('.short-markdown-field textarea.md-textarea')).toBeVisible()
      await shoot(page, info, 'channel', view)

      const project = await owner.createProject(workspaceId, `QA views plan ${tag}`)
      const sprint = await owner.createSprint(project.id, `Sprint ${tag}`, '2026-12-14', '2026-12-25')
      await call(request, 'PATCH', `/v1/sprints/${sprint.id}`, { expectedVersion: sprint.version, goal: 'Ship the **login**' })
      await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
      await page.getByRole('button', { name: 'Edit goal', exact: true }).click()
      await expect(page.locator('.short-markdown-field textarea.md-textarea')).toBeVisible()
      await shoot(page, info, 'sprint-goal', view)

      const workflow = await call<{ version: number; states: Array<{ id: string; category: string }> }>(request, 'GET', `/v1/projects/${project.id}/workflow`)
      const stateOf = (category: string) => workflow.states.find((state) => state.category === category)!.id
      await call(request, 'POST', `/v1/projects/${project.id}/workflow/apply`, {
        mode: 'FLEXIBLE',
        expectedWorkflowVersion: workflow.version,
        acknowledgedWarnings: ['restriction_added', 'mode_tightened', 'transitions_removed', 'states_without_exit', 'mode_loosened', 'restriction_removed'],
        transitions: [{ name: 'Start with a reason', fromStatusId: stateOf('NOT_STARTED'), toStatusId: stateOf('IN_PROGRESS'), rules: [{ kind: 'INPUT', fields: [], reason: true }] }],
      })
      const ticket = await owner.createTicket(project.id, `${tag} views ticket`)
      // The change is tried as it is and answered 422 (a reason is needed); the ticket's own State field opens the dialog at every width.
      await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
      await page.locator('.detail-panel').getByRole('button', { name: 'State: Todo', exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: /In Progress/ }).or(page.getByRole('menuitem', { name: /In Progress/ })).or(page.getByRole('option', { name: /In Progress/ })).first().click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.locator('.short-markdown-field textarea.md-textarea')).toBeVisible()
      await dialog.locator('.short-markdown-field textarea.md-textarea').fill('waiting for **legal**')
      await shoot(page, info, 'reason-dialog', view)
      await dialog.getByRole('button', { name: 'Change' }).click()
      await expect(dialog).toBeHidden()
      await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
      await page.getByRole('tab', { name: 'Activity' }).click()
      await expect(page.locator('[data-activity-reason] strong')).toHaveText('legal')
      await shoot(page, info, 'activity-reason', view)

      const definition = {
        schema: 1,
        trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed' },
        branchMode: 'IF_ELSE',
        branches: [{ name: '', actions: [{ kind: 'comment', params: { text: '**Review** {{ticket.key}}: {{ticket.title}}', format: 'markdown' } }] }],
        scope: { projectIds: [project.id], channelIds: [], disclosureChannelIds: [] },
        settings: { allowChain: false, maxDepth: 3, failureNotify: 'OWNER', timeZone: null },
      }
      const rule = await call<{ id: string }>(request, 'POST', '/v1/automation/rules', { workspaceId, scopeKind: 'PROJECT', projectId: project.id, name: `QA views rule ${tag}`, definition })
      try {
        await page.goto(`/w/${workspaceId}/automation/${rule.id}`)
        await page.getByRole('tab', { name: 'Then' }).click()
        await expect(page.locator('[data-example-preview] strong')).toHaveText('Review')
        await page.locator('[data-example-preview]').scrollIntoViewIfNeeded()
        await shoot(page, info, 'automation-text', view)
      } finally {
        await request.fetch(`/v1/automation/rules/${rule.id}`, { method: 'DELETE', headers: HEADERS })
      }
    })
  })
}
