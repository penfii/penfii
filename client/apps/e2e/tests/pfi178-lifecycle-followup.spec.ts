import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs } from '../support/api'
import { expect, test } from '../support/test'

// PFI-178 in a real browser against a disposable stack: a Project that another session moves to the trash, an archived Project's
// read-only look, and the layout items that only a browser can measure. Data is made through the API under names that start
// with e2e-178-; what a test made goes to the trash at its end (nothing can be deleted through the API).

const headers = { 'x-penfii-client': '1' }
type Command = 'archive' | 'unarchive' | 'trash' | 'restore-from-trash'

async function projectCommand(request: APIRequestContext, id: string, name: Command): Promise<number> {
  const response = await request.fetch(`/v1/projects/${id}/commands/${name}`, { method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() }, data: {} })
  return response.status()
}

async function made(request: APIRequestContext, label: string) {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const tag = `e2e-178-${label}-${randomUUID().slice(0, 6)}`
  const project = await api.createProject(workspace, tag)
  return { api, workspace, tag, project }
}

test('A Project that another session moves to the trash turns into the trash screen at once: no tabs, no failed reads, one notice, and the restore brings it back', async ({ page }) => {
  const request = page.request
  const { api, workspace, project, tag } = await made(request, 'remote')
  try {
    await api.createTicket(project.id, `${tag} ticket`)
    // The Project's feed says it is ready, and then the reads that follow have settled: trashing earlier would make a read answer
    // "not found" for a reason that is not under test. Both are waited for, not timed.
    const ready = new Promise<void>((resolve) => {
      page.on('websocket', (socket) => {
        if (!socket.url().includes(`/v1/ws/projects/${project.id}`)) return
        socket.on('framereceived', (frame) => { if (String(frame.payload).includes('project.ready')) resolve() })
      })
    })
    await page.goto(`/w/${workspace}/projects/${project.id}/work`)
    await expect(page.locator('.project-tabs')).toBeVisible()
    await ready
    await page.waitForLoadState('networkidle')
    // The browser watch fails this test on any failed request or console error: the board, labels, members, ticket types, planning,
    // workflow and views reads of the open Project must not answer "not found" now.
    expect(await projectCommand(request, project.id, 'trash')).toBeLessThan(300)
    await expect(page.getByRole('heading', { name: 'This Project is in the trash' })).toBeVisible()
    await expect(page.locator('.project-tabs')).toHaveCount(0)
    await expect(page.getByText('This Project can no longer be opened.')).toHaveCount(1)
    // Time for any late read to answer.
    await page.waitForTimeout(1500)
    await expect(page.getByText('This Project can no longer be opened.')).toHaveCount(1)

    await page.getByRole('button', { name: 'Restore', exact: true }).click()
    await expect(page.locator('.project-tabs')).toBeVisible()
    await expect(page.getByRole('heading', { name: tag })).toBeVisible()
    await expect(page.getByText(`${tag} ticket`)).toBeVisible()
  } finally {
    await projectCommand(request, project.id, 'trash')
  }
})

test('An archived Project shows its templates, estimate unit and calendar as values, and its ticket panel as text, with no picker or arrow', async ({ page }) => {
  const request = page.request
  const { api, workspace, project, tag } = await made(request, 'frozen')
  try {
    await request.fetch(`/v1/projects/${project.id}/ticket-templates`, { method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() }, data: { name: `${tag} Bug`, title: '[Bug] ', isDefault: true } })
    const ticket = await api.createTicket(project.id, `${tag} ticket`)
    expect(await projectCommand(request, project.id, 'archive')).toBeLessThan(300)

    await page.goto(`/w/${workspace}/projects/${project.id}/settings`)
    const frozen = page.locator('.life-frozen')
    await expect(frozen.getByText(`${tag} Bug`)).toBeVisible()
    await expect(frozen.getByText('Read only')).toHaveCount(4)
    await expect(frozen.locator('select, input, textarea, button')).toHaveCount(0)
    // The default badge keeps the width of its text, not the width of the row.
    const badge = frozen.locator('.templates-row-main .state-chip').first()
    const width = (await badge.boundingBox())?.width ?? 0
    const row = (await frozen.locator('.templates-row-main').first().boundingBox())?.width ?? 0
    expect(width).toBeGreaterThan(0)
    expect(width).toBeLessThan(row / 2)

    await page.goto(`/w/${workspace}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    const panel = page.locator('.ticket-panel')
    await expect(panel.getByText('This Project is archived. It is read-only.')).toBeVisible()
    await expect(panel.locator('.prop-frozen').first()).toBeVisible()
    await expect(panel.getByRole('combobox', { name: 'Priority' })).toHaveCount(0)
    await expect(panel.getByRole('combobox', { name: 'Assignee' })).toHaveCount(0)
    // No comment box for an archived Project.
    await expect(panel.getByRole('textbox', { name: 'Write a comment' })).toHaveCount(0)
  } finally {
    await projectCommand(request, project.id, 'trash')
  }
})

test('The recent visits list follows its tabs closely, and the sidebar of an archived Project lists its channels only as archived', async ({ page }) => {
  const request = page.request
  const { workspace, project, tag } = await made(request, 'layout')
  try {
    await page.goto(`/w/${workspace}/projects/${project.id}`)
    await expect(page.getByRole('heading', { name: tag })).toBeVisible()
    await page.goto(`/w/${workspace}/recent`)
    const tabs = page.locator('.recent-page .tabs')
    await expect(tabs).toBeVisible()
    const first = page.locator('.recent-page .recent-row').first()
    await expect(first).toBeVisible()
    const tabsBottom = (await tabs.boundingBox())?.y ?? 0
    const tabsHeight = (await tabs.boundingBox())?.height ?? 0
    const rowTop = (await first.boundingBox())?.y ?? 0
    // The group heading and its margins only: not the 190 px of empty space that the head used to leave above the list.
    expect(rowTop - (tabsBottom + tabsHeight)).toBeLessThan(80)
    const head = (await page.locator('.recent-head').boundingBox())?.height ?? 0
    expect(head).toBeLessThan(140)

    // An archived Project: all of its channels are in the archived group, and the sidebar does not also say there are none.
    expect(await projectCommand(request, project.id, 'archive')).toBeLessThan(300)
    await page.goto(`/w/${workspace}/projects/${project.id}`)
    await expect(page.getByRole('button', { name: /Archived channels/ })).toBeVisible()
    await expect(page.getByText('No channels you can see')).toHaveCount(0)
  } finally {
    await projectCommand(request, project.id, 'trash')
  }
})
