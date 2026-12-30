import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { fixtureBoard, fixtureWorkflow, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getProjectWorkflow: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getTicketComments: vi.fn(), getTicketActivity: vi.fn(), getTicketRevisions: vi.fn(), getTicketAttachments: vi.fn(),
  getSubscription: vi.fn(), watch: vi.fn(), unwatch: vi.fn(), addLater: vi.fn(), removeLater: vi.fn(), addFavorite: vi.fn(), removeFavorite: vi.fn(),
  getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), getTicketDependencies: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DetailPanelHost } from './testHost'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DESKTOP, PHONE, setViewport } from '../../test/viewport'

const PATH = '/w/w/projects/p/work'
const tickets = [
  ticket({ id: 'a', key: 'PFI-001', title: 'API login', statusId: 's-todo' }),
  ticket({ id: 'b', key: 'PFI-002', title: 'Login page', statusId: 's-doing' }),
]

function mount() {
  return renderWithProviders(<><DetailPanelHost /><NoticeHost /></>, { route: `${PATH}?panel=ticket:a`, path: '/w/:workspaceId/projects/:projectId/work' })
}

/** A panel of the given width: the observer reports it once and the head folds its actions or not. */
function panelWidth(width: number) {
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver) }
    unobserve() {}
    disconnect() {}
  })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getProjectLabels.mockResolvedValue([])
  api.getProjectMembers.mockResolvedValue([])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getTicketChildren.mockResolvedValue([])
  api.getProjectViews.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: true, pins: [] })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.getTicketDependencies.mockResolvedValue({ ticketId: 'a', blockedBy: [], blocks: [], related: [], canEdit: true, canWaive: false })
  api.getTicketComments.mockResolvedValue([])
  api.getTicketAttachments.mockResolvedValue([])
  api.getTicketActivity.mockResolvedValue({ items: [], nextCursor: null })
  api.getTicketRevisions.mockResolvedValue({ items: [], nextBefore: null })
  api.getSubscription.mockResolvedValue({ targetKind: 'TICKET', targetId: 'a', mode: 'NONE', watching: false, version: 0 })
  api.getProjectBoard.mockResolvedValue(fixtureBoard(tickets))
  api.getTicket.mockResolvedValue(tickets[0])
  setViewport(DESKTOP)
})
afterEach(() => { act(() => dismissNotice()); cleanup(); vi.unstubAllGlobals() })

describe('ticket panel header', () => {
  it('shows a State the strict Workflow does not lead to as a disabled choice with the reason (PR-16, M43)', async () => {
    api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow({ mode: 'CONTROLLED', transitions: [{ id: 't1', name: 'Start', fromStatusId: 's-todo', toStatusId: 's-doing', typeIds: null, hierarchyKinds: null, rules: [] }] }))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Change state: Todo' }))
    const choices = await screen.findByRole('group', { name: /^Change state of / })
    const done = await within(choices).findByRole('button', { name: /^Done/ })
    expect((done as HTMLButtonElement).disabled).toBe(true)
    expect(done.textContent).toContain('No transition leads here from Todo')
    expect((within(choices).getByRole('button', { name: 'In Progress' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps Previous / Next as their own buttons, apart from Watch and Save', async () => {
    mount()
    const group = await screen.findByRole('group', { name: 'Neighbouring tickets' })
    const prev = within(group).getByRole('button', { name: 'Previous —' }) as HTMLButtonElement
    const next = within(group).getByRole('button', { name: 'Next PFI-002' })
    expect(prev.disabled).toBe(true)
    expect(next.getAttribute('title')).toBe('Next PFI-002')
    // Watch and Save are not inside the navigation group, so one cannot sit on top of the other.
    expect(within(group).queryByRole('button', { name: /watch|later|favorite/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Watch: get ordinary updates for this item' })).toBeTruthy()
    // The More menu is at every width; wide, it holds what Favorite / Later / Pin do not: Copy.
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    const menu = await screen.findByRole('menu', { name: 'More actions' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Copy', 'Move to project', 'Mirror'])
  })

  it('folds Favorite, Later and Pin into a More menu in a narrow panel and keeps Watch and Previous / Next', async () => {
    panelWidth(480)
    api.addLater.mockResolvedValue({})
    mount()
    await waitFor(() => expect(document.querySelector('.ticket-more')).not.toBeNull())
    const more = await screen.findByRole('button', { name: 'More actions' })
    expect(screen.getByRole('group', { name: 'Neighbouring tickets' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Watch: get ordinary updates for this item' })).toBeTruthy()
    fireEvent.click(more)
    const menu = await screen.findByRole('menu', { name: 'More actions' })
    expect(within(menu).getAllByRole('menuitemcheckbox').map((item) => item.textContent)).toEqual([
      expect.stringContaining('Add to Favorites'),
      expect.stringContaining('Save for later'),
      expect.stringContaining('Pin for the project'),
    ])
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Copy', 'Move to project', 'Mirror'])
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: /Save for later/ }))
    await waitFor(() => expect(api.addLater).toHaveBeenCalledWith('w', 'a'))
    expect(screen.queryByRole('menu')).toBeNull()
    expect((await screen.findByText('Saved for later'))).toBeTruthy()
  })

  it.each([[480, 'narrow'], [900, 'wide']])('asks for Watch, Later and the Pins once when a %ipx panel is opened and the observer reports late (%s)', async (width) => {
    // A real observer reports a moment after the panel is mounted. The head must not start in the other arrangement and
    // swap, which mounted the three queries twice and cancelled the first reads (PFI-144).
    const clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { window.setTimeout(() => this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver), 20) }
      unobserve() {}
      disconnect() {}
    })
    mount()
    await screen.findByRole('button', { name: width < 600 ? 'More actions' : 'Save for later' })
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 60)) })
    expect(api.getSubscription).toHaveBeenCalledTimes(1)
    expect(api.getLater).toHaveBeenCalledTimes(1)
    expect(api.getProjectPins).toHaveBeenCalledTimes(1)
    clientWidth.mockRestore()
  })

  it('closes the menu on Escape without closing the ticket, and returns focus to the button', async () => {
    panelWidth(480)
    mount()
    await waitFor(() => expect(document.querySelector('.ticket-more')).not.toBeNull())
    const more = await screen.findByRole('button', { name: 'More actions' })
    fireEvent.click(more)
    const menu = await screen.findByRole('menu')
    fireEvent.keyDown(within(menu).getAllByRole('menuitemcheckbox')[0], { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(more)
    expect(screen.getByRole('complementary', { name: /ticket/i })).toBeTruthy()
  })

  it('does not show Previous / Next on a phone', async () => {
    setViewport(PHONE)
    mount()
    await screen.findByRole('button', { name: 'Favorite or save for later' })
    expect(screen.queryByRole('group', { name: 'Neighbouring tickets' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^(Previous|Next) / })).toBeNull()
  })

  it('announces Stop watching with Undo, and Undo watches again', async () => {
    api.getSubscription.mockResolvedValue({ targetKind: 'TICKET', targetId: 'a', mode: 'AUTO', watching: true, version: 1 })
    api.unwatch.mockResolvedValue({ watching: false })
    api.watch.mockResolvedValue({ watching: true })
    mount()
    const button = await screen.findByRole('button', { name: 'Stop watching' })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(api.unwatch).toHaveBeenCalledWith('TICKET', 'a'))
    const notice = await screen.findByText(/^Stopped watching/)
    expect(notice.closest('[role="status"]')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(api.watch).toHaveBeenCalledWith('TICKET', 'a'))
    expect(await screen.findByText('Now watching')).toBeTruthy()
  })

  it('keeps a failed Watch change on screen until dismissed', async () => {
    api.watch.mockRejectedValue(new ApiError(403, 'forbidden', 'x'))
    mount()
    const button = await screen.findByRole('button', { name: 'Watch: get ordinary updates for this item' })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(button)
    expect(await screen.findByText('Could not change watching')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Could not change watching')).toBeNull()
  })
})

describe('what a ticket is about comes first (L24)', () => {
  it('keeps State, Assignee, Priority and Due up front and folds the rest, naming the values it holds, before the description', async () => {
    api.getTicket.mockResolvedValue({ ...tickets[0], labels: [{ id: 'l1', name: 'backend', color: null }, { id: 'l2', name: 'urgent', color: null }] })
    mount()
    const more = await screen.findByRole('button', { name: /More properties/ })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(more.textContent).toContain('Labels 2')
    const region = document.getElementById(more.getAttribute('aria-controls')!)!
    // The folded rows, watchers and planning live in the folded part, so the keyboard meets them where the eye does.
    expect(within(region).getByRole('combobox', { name: 'Requester' })).toBeTruthy()
    expect(region.querySelector('.ticket-section.planning, .side-extra')).not.toBeNull()
    // The State is a menu button (X2-08), named "State: <its name>"; Assignee and Priority are selects.
    expect(region.contains(screen.getByRole('button', { name: /^State: / }))).toBe(false)
    for (const name of ['Assignee', 'Priority']) expect(region.contains(screen.getByRole('combobox', { name }))).toBe(false)
    const description = document.getElementById('ticket-description')!
    expect(more.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // An explanation is tied to its field, not a sentence of its own in the way.
    const due = screen.getByLabelText('Due date')
    expect(document.getElementById(due.getAttribute('aria-describedby')!)?.textContent).toMatch(/date/)
    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
  })
})

describe('a Ticket of an archived Project', () => {
  it('names the archive as the reason it is read-only and offers no comment box (PFI-156)', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [], archivedAt: '2026-12-17T06:00:00Z' }], channels: [], dms: [] })
    api.getProjectBoard.mockResolvedValue({ ...fixtureBoard(tickets), canEdit: false })
    mount()
    expect(await screen.findByText('This Project is archived. It is read-only.')).toBeTruthy()
    expect(screen.queryByText(/do not have permission to edit|cannot edit this project/i)).toBeNull()
    await waitFor(() => expect(api.getTicketComments).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Comment' })).toBeNull()
  })

  it('offers the comment box in a Project that is not archived', async () => {
    mount()
    expect(await screen.findByRole('button', { name: 'Comment' })).toBeTruthy()
  })
})
