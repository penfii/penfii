import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MirrorCard } from '@penfii/contracts'
import { fixtureBoard, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(), getProjectLabels: vi.fn(),
  getTicket: vi.fn(), getTicketComments: vi.fn(), getTicketAttachments: vi.fn(), getTicketChildren: vi.fn(), getTicketDependencies: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
// The panel loads its comments as a separate chunk; these tests do not look at them, and loading them (with the editor they
// carry) is work that grows with how busy the machine is.
vi.mock('./CommentsTab', () => ({ CommentList: () => null, CommentComposer: () => null }))
// What the test below checks is that the panel shows the source's current description. Two things it would otherwise pay for
// inside the test, and that cost several times more on a busy machine: loading the ticket panel's lazy chunk, and running the
// Markdown pipeline for the first time in the process (about 350 ms of cold code). Both are done once here.
beforeAll(async () => {
  await import('./TicketPanel')
  const { MarkdownView } = await import('../../markdown')
  const { I18nProvider } = await import('../../i18n/I18nProvider')
  const { unmount } = render(<I18nProvider><MarkdownView source={'## Warm-up\n\ntext'} context="document" /></I18nProvider>)
  unmount()
})

import { Work } from './Work'
import { DetailPanelHost } from './testHost'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DESKTOP, setViewport } from '../../test/viewport'

const card = { mirrorId: 'm1', ticket: ticket({ id: 'x', key: 'QUD-004', title: 'qa-ui child task', statusId: 'other' }), sourceProject: { id: 'o', name: 'Other', prefix: 'QUD' }, sourceStatus: { id: 'o1', name: 'Todo', category: 'NOT_STARTED' }, placementStatusId: 's-todo', sortKey: '1024', version: 1, canPlace: false, canRemove: false } as unknown as MirrorCard

beforeEach(() => {
  setViewport(DESKTOP)
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  for (const name of ['getProjectLabels', 'getProjectMembers', 'getProjectTicketTypes', 'getProjectViews', 'getFavorites', 'getLater']) api[name as 'getProjectLabels']!.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: true, pins: [] })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
})
afterEach(cleanup)

describe('a Board that holds only a Mirror card', () => {
  it('does not say there are no tickets, counts the Mirror apart and keeps key and title as separate lines', async () => {
    const board = fixtureBoard([])
    board.columns[0]!.mirrors = [card]
    board.columns[0]!.mirrorCount = 1
    api.getProjectBoard.mockResolvedValue(board)
    renderWithProviders(<Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />, { route: '/w/w/projects/p/work?layout=board', path: '/w/:workspaceId/projects/:projectId/work' })
    const todo = await screen.findByRole('region', { name: 'Todo' })
    expect(within(todo).getByText('qa-ui child task')).toBeTruthy()
    expect(within(todo).getByText('+ 1 Mirror')).toBeTruthy()
    expect(within(todo).queryByText('No tickets')).toBeNull()
    expect(screen.queryByText(/No tickets yet/)).toBeNull()
    // The key and the title are their own elements, never one run of text.
    expect(within(todo).getByText('QUD-004').parentElement).toBe(within(todo).getByText('qa-ui child task').parentElement)
    expect(within(todo).getByText('QUD-004').textContent).not.toContain('qa-ui')
  })

  // The a11y pass (axe, heading-order): a column's name is a second-level heading under the page's first-level one.
  it('heads each Board column with a second-level heading', async () => {
    const board = fixtureBoard([])
    board.columns[0].mirrors = [{ ...card, ticket: { ...card.ticket, projectId: 'o' } }]
    api.getProjectBoard.mockResolvedValue(board)
    renderWithProviders(<Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />, { route: '/w/w/projects/p/work?layout=board', path: '/w/:workspaceId/projects/:projectId/work' })
    await screen.findAllByRole('article', { name: 'QUD-004 (Mirror)' })
    const columns = document.querySelectorAll('.board-col')
    expect(columns.length).toBeGreaterThan(0)
    for (const column of Array.from(columns)) expect(column.querySelector('h1, h2, h3, h4')?.tagName).toBe('H2')
  })

  it('opens the source ticket and renders its current Markdown description', async () => {
    const source = ticket({ id: card.ticket.id, projectId: 'o', title: 'Source ticket', descriptionMd: '## Current origin' })
    const board = fixtureBoard([])
    board.columns[0].mirrors = [{ ...card, ticket: { ...card.ticket, projectId: 'o' } }]
    api.getProjectBoard.mockImplementation(async (id: string) => id === 'o' ? { ...fixtureBoard([source]), projectId: 'o' } : board)
    api.getTicket.mockResolvedValue(source)
    api.getTicketComments.mockResolvedValue([])
    api.getTicketAttachments.mockResolvedValue([])
    api.getTicketChildren.mockResolvedValue([])
    api.getTicketDependencies.mockResolvedValue({ blockedBy: [], blocks: [], related: [], canEdit: false, canWaive: false })
    renderWithProviders(<><Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} /><DetailPanelHost /></>, { route: '/w/w/projects/p/work?layout=board', path: '/w/:workspaceId/projects/:projectId/work' })
    const [mirror] = await screen.findAllByRole('article', { name: 'QUD-004 (Mirror)' })
    fireEvent.click(within(mirror).getByRole('button'))
    const detail = await screen.findByRole('complementary', { name: 'Ticket detail' })
    expect(await within(detail).findByRole('heading', { name: 'Current origin' })).toBeTruthy()
    expect(api.getTicket).toHaveBeenCalledWith(source.id)
  })
})
