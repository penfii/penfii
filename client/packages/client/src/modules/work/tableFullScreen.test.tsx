import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureBoard, fixtureWorkflow, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getSpace: vi.fn(), getProjectLabels: vi.fn(), getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(),
  getProjectViews: vi.fn(), getWideViews: vi.fn(), createProjectView: vi.fn(), updateProjectView: vi.fn(),
  getProjectPlanning: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getProjectWorkflow: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { isFullScreenAddress } from '../../shell/fullScreen'
import { renderWithProviders } from '../../test/renderWithProviders'
import { moveColumn, tableColumns } from './viewModel'
import { Work } from './Work'

function Where() {
  const location = useLocation()
  return <output data-testid="where">{location.pathname + location.search}</output>
}

const projectWork = <Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />
const mount = (path: string) => renderWithProviders(<>{projectWork}<Where /></>, { route: path, path: '/w/:workspaceId/projects/:projectId/work' })
const where = () => screen.getByTestId('where').textContent ?? ''
const headers = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((header) => header.textContent?.replace(/[↑↓]/g, '').trim()).filter(Boolean)

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getProjectLabels.mockResolvedValue([])
  api.getProjectMembers.mockResolvedValue([])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getProjectViews.mockResolvedValue([])
  api.getWideViews.mockResolvedValue([])
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
  api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', key: 'PFI-001', title: 'API login', priority: 'HIGH' })]))
})
afterEach(cleanup)

describe('Table columns: order', () => {
  it('keeps the order the person chose, with the Key and Title always there', () => {
    const display = (columns: Parameters<typeof tableColumns>[0]['display']['columns']) => ({ filter: {} as never, group: 'NONE' as never, sort: { field: 'RANK' as const, dir: 'ASC' as const }, display: { subtasks: true, compact: false, columns } })
    expect(tableColumns(display(['PRIORITY', 'KEY', 'TITLE', 'STATE']), false)).toEqual(['PRIORITY', 'KEY', 'TITLE', 'STATE'])
    expect(tableColumns(display(['STATE', 'PRIORITY']), false)).toEqual(['KEY', 'TITLE', 'STATE', 'PRIORITY'])
    expect(tableColumns(display(['STATE', 'KEY', 'TITLE']), true)).toEqual(['STATE', 'KEY', 'TITLE', 'PROJECT'])
    expect(tableColumns(display([]), false)).toEqual(['KEY', 'TITLE', 'STATE', 'ASSIGNEE', 'PRIORITY', 'LABELS', 'SPRINT', 'DUE_ON'])
    expect(moveColumn(['KEY', 'TITLE', 'STATE'], 'STATE', -1)).toEqual(['KEY', 'STATE', 'TITLE'])
    expect(moveColumn(['KEY', 'TITLE', 'STATE'], 'KEY', -1)).toEqual(['KEY', 'TITLE', 'STATE'])
  })

  it('moves a column from the Display panel, for this person only, and keeps it after a reload', async () => {
    const first = mount('/w/w/projects/p/work?layout=table')
    await screen.findByRole('table')
    expect(headers().slice(0, 5)).toEqual(['Key', 'Title', 'State', 'Assignee', 'Priority'])
    fireEvent.click(screen.getByRole('button', { name: 'Display' }))
    expect((screen.getByRole('checkbox', { name: 'Title' }) as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Move Priority earlier' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move Priority earlier' }))
    await waitFor(() => expect(headers().slice(0, 5)).toEqual(['Key', 'Title', 'Priority', 'State', 'Assignee']))
    expect(api.updateProjectView).not.toHaveBeenCalled()
    const stored = Object.keys(localStorage).filter((key) => key.startsWith('penfii.work.display.'))
    expect(stored).toHaveLength(1)
    expect(JSON.parse(localStorage.getItem(stored[0]) ?? '{}').columns.slice(0, 3)).toEqual(['KEY', 'TITLE', 'PRIORITY'])
    first.unmount()
    mount('/w/w/projects/p/work?layout=table')
    await screen.findByRole('table')
    expect(headers().slice(0, 3)).toEqual(['Key', 'Title', 'Priority'])
  })
})

describe('Table full screen', () => {
  it('is only honoured on a Project work address', () => {
    expect(isFullScreenAddress('/w/w/projects/p/work', '?full=1&layout=table')).toBe(true)
    expect(isFullScreenAddress('/w/w/projects/p/board', '?full=1')).toBe(true)
    expect(isFullScreenAddress('/w/w/projects/p/work', '?layout=table')).toBe(false)
    expect(isFullScreenAddress('/w/w/inbox', '?full=1')).toBe(false)
    expect(isFullScreenAddress('/w/w/projects/p/settings', '?full=1')).toBe(false)
  })

  it('enters with the toggle, leaves with Escape and gives focus back to the toggle', async () => {
    mount('/w/w/projects/p/work?layout=table')
    await screen.findByRole('table')
    const toggle = screen.getByRole('button', { name: 'Full screen' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(toggle)
    await waitFor(() => expect(where()).toContain('full=1'))
    expect(screen.getByRole('button', { name: 'Full screen' }).getAttribute('aria-pressed')).toBe('true')
    ;(document.activeElement as HTMLElement | null)?.blur()
    act(() => { fireEvent.keyDown(window, { key: 'Escape' }) })
    await waitFor(() => expect(where()).not.toContain('full=1'))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Full screen' }))
  })

  it('leaves an address opened with full=1 by rewriting it, and leaves Escape to an open Ticket panel', async () => {
    mount('/w/w/projects/p/work?layout=table&full=1&panel=ticket:a')
    await screen.findByRole('table')
    act(() => { fireEvent.keyDown(window, { key: 'Escape' }) })
    expect(where()).toContain('full=1')
    cleanup()
    mount('/w/w/projects/p/work?layout=table&full=1')
    await screen.findByRole('table')
    act(() => { fireEvent.keyDown(window, { key: 'Escape' }) })
    await waitFor(() => expect(where()).toBe('/w/w/projects/p/work?layout=table'))
  })

  it('is dropped from the address by a layout that does not offer it', async () => {
    mount('/w/w/projects/p/work?layout=board&full=1')
    await waitFor(() => expect(where()).not.toContain('full=1'))
    expect(screen.queryByRole('button', { name: 'Full screen' })).toBeNull()
  })
})
