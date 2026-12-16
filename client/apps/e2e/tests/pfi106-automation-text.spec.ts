import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-106: an automation action's text is the short Markdown field with a variable picker and a preview with example values.
// The preview reads nothing, runs nothing and sends nothing: the rule stays a draft and no run exists afterwards.

const HEADERS = { 'x-penfii-client': '1' }

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

for (const size of [{ name: '390', width: 390, height: 844 }, { name: '320', width: 320, height: 640 }]) {
  test(`at ${size.name}: the variable picker puts a variable at the caret and the preview shows example values only`, async ({ page, request }) => {
    await page.setViewportSize({ width: size.width, height: size.height })
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const tag = randomUUID().slice(0, 6)
    const project = await owner.createProject(workspaceId, `QA short auto ${tag}`)
    const definition = {
      schema: 1,
      trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed' },
      branchMode: 'IF_ELSE',
      branches: [{ name: '', actions: [{ kind: 'comment', params: { text: 'Moved: **done**', format: 'markdown' } }] }],
      scope: { projectIds: [project.id], channelIds: [], disclosureChannelIds: [] },
      settings: { allowChain: false, maxDepth: 3, failureNotify: 'OWNER', timeZone: null },
    }
    const rule = await call<{ id: string }>(request, 'POST', '/v1/automation/rules', { workspaceId, scopeKind: 'PROJECT', projectId: project.id, name: `QA short auto rule ${tag}`, definition })
    try {
      await logIn(page, accountA.email)
      await page.goto(`/w/${workspaceId}/automation/${rule.id}`)
      await page.getByRole('tab', { name: 'Then' }).click()
      const box = page.locator('.automation-markdown-field .short-markdown-field textarea.md-textarea')
      await expect(box).toBeVisible()
      await expect(box).toHaveValue('Moved: **done**')
      // The picker puts the variable where the caret is.
      await box.click()
      await box.press('Control+End')
      await page.getByLabel('Insert variable').selectOption('ticket.key')
      await expect(box).toHaveValue('Moved: **done**{{ticket.key}}')
      // Example values, shown at once, rendered by the format: Markdown here.
      const example = page.locator('[data-example-preview]')
      await expect(example).toContainText('Preview · example values')
      await expect(example.locator('strong')).toHaveText('done')
      // The rule has one Project the person sees: the made-up key takes its prefix (PFI-118).
      const { ticketPrefix } = project as { ticketPrefix?: string }
      expect(ticketPrefix, 'the created Project carries its prefix').toMatch(/^[A-Z][A-Z0-9]{1,9}$/)
      await expect(example).toContainText(`${ticketPrefix}-123`)
      await expect(example).not.toContainText('{{ticket.key}}')
      // Nothing is run or sent: no horizontal scroll, the rule is still a draft and has no run.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      expect(overflow).toBeLessThanOrEqual(0)
      const runs = await call<{ runs: unknown[] }>(request, 'GET', `/v1/automation/rules/${rule.id}/runs?limit=10`)
      expect(runs.runs).toEqual([])
    } finally {
      await request.fetch(`/v1/automation/rules/${rule.id}`, { method: 'DELETE', headers: HEADERS })
      await request.post('/v1/session/logout', { headers: HEADERS })
    }
  })
}
