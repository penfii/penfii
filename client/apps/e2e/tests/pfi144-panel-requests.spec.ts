import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { userSocketReady } from '../support/multiUser'

// PFI-144: opening a Ticket's panel asked for the Ticket's subscription, the person's Later list and the Project's pins
// twice and cancelled the first requests. The head started in the wide arrangement and folded into the More menu a moment
// later, when the browser's observer first reported the width, so the three queries were mounted twice. The panel is opened
// and left alone: each request is made once and none ends cancelled. (A failed request is also a problem for the browser
// watch of every spec; this one also counts.)

function watchPanelReads(page: Page, ticketId: string, workspaceId: string, projectId: string) {
  const wanted = new Map([
    [`/v1/tickets/${ticketId}/subscription`, 'subscription'],
    [`/v1/workspaces/${workspaceId}/later`, 'later'],
    [`/v1/projects/${projectId}/pins`, 'pins'],
  ])
  const reads: Record<string, number> = { subscription: 0, later: 0, pins: 0 }
  const failed: string[] = []
  page.on('request', (request) => {
    const name = request.method() === 'GET' ? wanted.get(new URL(request.url()).pathname) : undefined
    if (name) reads[name] = (reads[name] ?? 0) + 1
  })
  page.on('requestfailed', (request) => {
    if (request.method() === 'GET' && wanted.has(new URL(request.url()).pathname)) failed.push(`${new URL(request.url()).pathname} (${request.failure()?.errorText ?? ''})`)
  })
  return { reads, failed }
}

for (const [label, size] of [['wide', { width: 1500, height: 900 }], ['narrow', { width: 900, height: 900 }]] as const) {
  test(`a Ticket's panel opened in a ${label} window asks for its subscription, Later and pins once each`, async ({ page, request }) => {
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const project = await owner.createProject(workspaceId, `QA panel reads ${label} ${randomUUID().slice(0, 6)}`)
    const ticket = await owner.createTicket(project.id, 'Opened and left alone')
    await logIn(page, accountA.email)
    await page.setViewportSize(size)
    // The Board is open and quiet (the first catch-up of the person's socket is over) before the panel is opened by a click.
    const ready = userSocketReady(page)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
    await ready
    const card = page.getByRole('article').filter({ hasText: 'Opened and left alone' }).first()
    await expect(card).toBeVisible()
    await page.waitForLoadState('networkidle')
    const watch = watchPanelReads(page, ticket.id, workspaceId, project.id)
    await card.click()
    await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Opened and left alone')
    // The head shows its actions in the arrangement the width calls for, and nothing else is asked for after it settled.
    await expect(page.locator('.ticket-saved').first()).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(watch.reads).toEqual({ subscription: 1, later: 1, pins: 1 })
    expect(watch.failed).toEqual([])
  })
}
