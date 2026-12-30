import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { fixtureBoard, fixtureWorkflow, fixtureTicket } from './testFixtures'

const api = vi.hoisted(() => ({
  getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getProjectWorkflow: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getTicketComments: vi.fn(), getTicketActivity: vi.fn(),
  getTicketRevisions: vi.fn(), getTicketRevision: vi.fn(), createTicket: vi.fn(), updateTicket: vi.fn(), getTicketAttachments: vi.fn(),
  changeTicketStatus: vi.fn(), createTicketComment: vi.fn(), restoreTicket: vi.fn(), createProjectLabel: vi.fn(),
  moveTicket: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), getTicketDependencies: vi.fn(), assignSprint: vi.fn(),
  setTicketMilestones: vi.fn(), addTicketDependency: vi.fn(), removeDependency: vi.fn(), updateWorkflowState: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { Work } from './Work'
import { DetailPanelHost } from './testHost'
import { renderWithProviders } from '../../test/renderWithProviders'

const ticket = fixtureTicket
const boardOf = fixtureBoard

function mount(path: string) {
  return renderWithProviders(<><Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} /><DetailPanelHost /></>, { route: path, path: '/w/:workspaceId/projects/:projectId/work' })
}

const BOARD_PATH = '/w/w/projects/p/work'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getProjectLabels.mockResolvedValue([{ id: 'l1', name: 'backend', color: null }])
  api.getProjectMembers.mockResolvedValue([{ userId: 'u1', displayName: 'John Park' }])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getTicketChildren.mockResolvedValue([])
  api.getProjectViews.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.getTicketDependencies.mockResolvedValue({ ticketId: 't1', blockedBy: [], blocks: [], related: [], canEdit: true, canWaive: false })
  api.getTicketComments.mockResolvedValue([])
  api.getTicketAttachments.mockResolvedValue([])
  api.getTicketActivity.mockResolvedValue({ items: [], nextCursor: null })
  api.getTicketRevisions.mockResolvedValue({ items: [], nextBefore: null })
})
afterEach(cleanup)

describe('Board', () => {
  beforeAll(async () => {
    await import('../markdown-editor/MarkdownEditor')
  }, 60_000)

  it('shows compact cards with child progress and hides subtasks on request', async () => {
    const task = ticket({ id: 'task', title: 'Parent task', childSummary: { total: 2, done: 1, canceled: 0 }, assigneeName: 'John Park', priority: 'HIGH' })
    const sub = ticket({ id: 'sub', key: 'PFI-003', title: 'Child work', hierarchyKind: 'SUBTASK', parentId: 'task', parent: { id: 'task', key: 'PFI-001', title: 'Parent task', hierarchyKind: 'TASK' } })
    api.getProjectBoard.mockResolvedValue(boardOf([task, sub]))
    mount(BOARD_PATH)
    expect(await screen.findByText('Parent task')).toBeTruthy()
    expect(screen.getByText('1/2 subtasks')).toBeTruthy()
    expect(screen.getByText('High')).toBeTruthy()
    expect(screen.getByText(/↑ PFI-001/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Display' }))
    fireEvent.click(screen.getByLabelText('Show subtasks as tickets'))
    expect(screen.queryByText('Child work')).toBeNull()
  })

  it('opens the single Create Ticket panel from the board and shows the new ticket with its key', async () => {
    const created = ticket({ id: 'new', key: 'PFI-001', title: 'Write release notes', priority: 'HIGH', assigneeId: 'u1', assigneeName: 'John Park', dueOn: '2026-12-24', labels: [{ id: 'l1', name: 'backend', color: null }] })
    let board = boardOf([])
    api.getProjectBoard.mockImplementation(() => Promise.resolve(board))
    api.createTicket.mockImplementation(() => {
      board = boardOf([created])
      return Promise.resolve(created)
    })
    mount(BOARD_PATH)
    fireEvent.click(await screen.findByText('Add ticket'))
    const panel = await screen.findByRole('complementary', { name: 'Create ticket' })
    // Nothing is created by opening the panel, and a title is required.
    expect(api.createTicket).not.toHaveBeenCalled()
    const create = await within(panel).findByRole('button', { name: 'Create' })
    expect((create as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(within(panel).getByLabelText('Title *'), { target: { value: 'Write release notes' } })
    expect(await within(panel).findByRole('textbox', { name: 'Description' })).toBeTruthy()
    fireEvent.change(within(panel).getByLabelText('Assignee'), { target: { value: 'u1' } })
    fireEvent.change(within(panel).getByLabelText('Priority'), { target: { value: 'HIGH' } })
    fireEvent.click(within(panel).getByText('More properties'))
    fireEvent.change(within(panel).getByLabelText('Due date'), { target: { value: '2026-12-24' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'backend' }))
    // A new ticket starts in the initial state; the field shows it but cannot change it.
    expect((within(panel).getByLabelText('State') as HTMLSelectElement).disabled).toBe(true)
    fireEvent.click(create)
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    expect(api.createTicket).toHaveBeenCalledWith('p', {
      title: 'Write release notes', descriptionMd: '',
      hierarchyKind: 'TASK', parentId: null, channelId: null, statusId: 's-todo', assigneeId: 'u1', priority: 'HIGH',
      dueOn: '2026-12-24', labelIds: ['l1'], typeId: null,
    }, expect.any(String))
    expect(await screen.findByText('PFI-001')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
  })

  it('keeps everything that was entered when creating fails', async () => {
    api.getProjectBoard.mockResolvedValue(boardOf([]))
    api.createTicket.mockRejectedValue(new ApiError(409, 'other', 'x'))
    mount(BOARD_PATH)
    fireEvent.click(await screen.findByText('Add ticket'))
    const title = (await screen.findByLabelText('Title *')) as HTMLInputElement
    fireEvent.change(title, { target: { value: 'Keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Could not create')
    expect(title.value).toBe('Keep me')
  })

  it('requires a parent for a subtask and takes the channel from it', async () => {
    const parentTask = ticket({ id: 'task', key: 'PFI-002', title: 'Parent task', channelId: 'c1' })
    api.getProjectBoard.mockResolvedValue(boardOf([parentTask]))
    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [{ id: 'c1', name: 'backend', projectId: 'p' }], dms: [] })
    mount(BOARD_PATH)
    await screen.findByText('Parent task')
    cleanup()
    mount(`${BOARD_PATH}?panel=ticket-new&newProject=p&newKind=SUBTASK`)
    const title = await screen.findByLabelText('Title *')
    fireEvent.change(title, { target: { value: 'Collect logs' } })
    expect((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Channel'), { target: { value: 'c1' } })
    fireEvent.change(screen.getByLabelText('Parent'), { target: { value: 'task' } })
    expect((screen.getByLabelText('Channel') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('opens Create from a parent ticket with the parent and subtask kind already set', async () => {
    const parentTask = ticket({ id: 'task', key: 'PFI-002', title: 'Parent task', channelId: 'c1', childSummary: { total: 0, done: 0, canceled: 0 } })
    api.getProjectBoard.mockResolvedValue(boardOf([parentTask]))
    api.getTicket.mockResolvedValue(parentTask)
    mount(`${BOARD_PATH}?panel=ticket:task`)
    fireEvent.click(await screen.findByRole('button', { name: '+ Add subtask' }))
    const panel = await screen.findByRole('complementary', { name: 'Create ticket' })
    expect((within(panel).getByRole('radio', { name: 'Subtask' }) as HTMLInputElement).checked).toBe(true)
    expect((within(panel).getByLabelText('Parent') as HTMLSelectElement).value).toBe('task')
    expect((within(panel).getByLabelText('Channel') as HTMLSelectElement).disabled).toBe(true)
    // The panel says whose subtask this is without scrolling to the Parent field.
    expect(within(panel).getByRole('note').textContent).toBe('Creating a subtask of PFI-002 Parent task.')
  })

  it('is read only without edit access', async () => {
    api.getProjectBoard.mockResolvedValue(boardOf([ticket({})], false))
    mount(BOARD_PATH)
    expect(await screen.findByText('Fix login')).toBeTruthy()
    expect(screen.queryByText('Add ticket')).toBeNull()
    expect(screen.getByRole('note').textContent).toContain('Read only')
  })

  it('shows an error with retry when the board cannot load', async () => {
    api.getProjectBoard.mockRejectedValue(new Error('down'))
    mount(BOARD_PATH)
    expect(await screen.findByText('Could not load the board.')).toBeTruthy()
  })
})

describe('Ticket panel', () => {
  const task = ticket({
    id: 'task', title: 'Fix login', childSummary: { total: 2, done: 1, canceled: 0 }, revisionNo: 3,
    parent: { id: 'epic', key: 'PFI-010', title: 'Stability', hierarchyKind: 'EPIC' }, parentId: 'epic',
  })
  const epic = ticket({ id: 'epic', key: 'PFI-010', title: 'Stability', hierarchyKind: 'EPIC' })

  beforeAll(async () => {
    await import('../markdown-editor/MarkdownEditor')
  }, 60_000)

  beforeEach(() => {
    api.getProjectBoard.mockResolvedValue(boardOf([task, epic]))
    api.getTicket.mockImplementation((id: string) => Promise.resolve(id === 'task' ? task : epic))
    api.getTicketChildren.mockResolvedValue([ticket({ id: 'sub', key: 'PFI-003', title: 'Collect logs', hierarchyKind: 'SUBTASK', parentId: 'task', statusId: 's-done' })])
  })

  it('reads in the order Description, Hierarchy and subtasks, Dependencies, Sprint and Milestone, then Comments', async () => {
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    await within(panel).findByText('Collect logs')
    const headings = [...panel.querySelectorAll('.ticket-section > h3, .ticket-section-head > h3, .ticket-section [role="tablist"]')].map((node) => (node.tagName === 'H3' ? (node.textContent ?? '') : 'tabs'))
    const at = (label: string) => headings.findIndex((text) => text.toLowerCase().includes(label))
    expect(at('description')).toBeGreaterThan(-1)
    expect(at('description')).toBeLessThan(at('hierarchy'))
    expect(at('hierarchy')).toBeLessThan(at('dependenc'))
    // Sprint and Milestone sit in the properties column beside the main reading order.
    expect(at('dependenc')).toBeLessThan(headings.indexOf('tabs'))
  })

  // KB-PANEL: a ticket that opens puts the focus on the panel's heading, which names it, so Tab goes on from the top of
  // the panel and typing lands in no field; the comment box at the end never takes it.
  it('puts the focus on the heading that names the ticket when it opens, and again when another ticket opens in it', async () => {
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    await within(panel).findByText('Collect logs')
    const heading = within(panel).getByRole('heading', { level: 2, name: /Fix login/ })
    await waitFor(() => expect(document.activeElement).toBe(heading))
    expect(heading.getAttribute('tabindex')).toBe('-1')
    // The heading is its own element named by its text, not the row of controls (no div or button inside a heading).
    expect(heading.hasAttribute('aria-label')).toBe(false)
    expect(heading.querySelector('div, button, select')).toBeNull()
    expect(heading.textContent).toBe('PFI-001 Fix login')
    fireEvent.click(within(panel).getByRole('button', { name: 'Open PFI-010' }))
    await waitFor(() => expect(document.activeElement).toBe(within(panel).getByRole('heading', { level: 2, name: /Stability/ })))
  })

  // X2-08: a closed native select saved on every ArrowDown, so browsing walked the ticket through the states (each one
  // recorded, notified, able to start automation) and lost the focus. The State is the same menu as in the List and Table.
  it('changes the State only when one is chosen, and keeps the focus on the control', async () => {
    api.changeTicketStatus.mockResolvedValue({ ...task, statusId: 's-doing', revisionNo: 4 })
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    const control = await within(panel).findByRole('button', { name: 'Change state: Todo' })
    control.focus()
    fireEvent.keyDown(control, { key: 'ArrowDown' })
    fireEvent.keyDown(control, { key: 'ArrowDown' })
    expect(api.changeTicketStatus).not.toHaveBeenCalled()
    fireEvent.click(control)
    fireEvent.click(await within(panel).findByRole('button', { name: 'In Progress' }))
    await waitFor(() => expect(api.changeTicketStatus).toHaveBeenCalledTimes(1))
    expect(api.changeTicketStatus).toHaveBeenCalledWith('task', expect.objectContaining({ statusId: 's-doing' }), expect.any(String))
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Change state: /))
  })

  it('opens beside the board with parent, subtasks and progress', async () => {
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    expect(await within(panel).findByRole('button', { name: 'Open PFI-010' })).toBeTruthy()
    expect(await within(panel).findByText('Collect logs')).toBeTruthy()
    expect(within(panel).getByText('1/2 done')).toBeTruthy()
    // The a11y pass (axe, aria-progressbar-name): the bar has a name.
    expect(within(panel).getByRole('progressbar', { name: /1\/2 done/ })).toBeTruthy()
    expect(screen.getByText('Fix login', { selector: '.ticket-card-title' })).toBeTruthy()
  })

  it('keeps the description in read mode on body click and enters the Markdown editor only from Edit', async () => {
    const described = { ...task, descriptionMd: Array.from({ length: 12 }, (_, index) => `Paragraph ${index + 1}`).join('\n\n') }
    api.getProjectBoard.mockResolvedValue(boardOf([described, epic]))
    api.getTicket.mockResolvedValue(described)
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    await within(panel).findByText('Collect logs')
    await waitFor(() => expect(panel.querySelector('.ticket-description-read')).toBeTruthy())
    const read = panel.querySelector('.ticket-description-read') as HTMLElement
    // The a11y pass (axe, nested-interactive): the text holds links and checkboxes, so it is not a button itself; a real button
    // beside it expands and folds it, and a click on the text still does.
    expect(read.getAttribute('role')).toBeNull()
    expect(read.getAttribute('tabindex')).toBeNull()
    const toggle = read.parentElement!.querySelector('.description-toggle') as HTMLElement
    expect(toggle.textContent).toBe('Show more')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(within(panel).queryByRole('textbox', { name: 'Description' })).toBeNull()
    fireEvent.click(read)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toBe('Show less')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(within(panel).queryByRole('textbox', { name: 'Description' })).toBeNull()

    fireEvent.click(within(panel).getByRole('button', { name: 'Edit description' }))
    // The description's editor, apart from the comment box below it (which is an editor too).
    await waitFor(() => expect(panel.querySelector('.description-edit textarea')).toBeTruthy())
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel edit' }))
    await waitFor(() => expect(panel.querySelector('.description-edit textarea')).toBeNull())
    expect(within(panel).getByRole('button', { name: 'Edit description' })).toBeTruthy()
  })

  describe('Escape in the description editor', () => {
    const SAVED = 'Saved text'
    const EDITOR = '.description-edit textarea'
    afterEach(() => { vi.restoreAllMocks() })

    async function openEditor() {
      const described = { ...task, descriptionMd: SAVED }
      api.getProjectBoard.mockResolvedValue(boardOf([described, epic]))
      api.getTicket.mockResolvedValue(described)
      mount(`${BOARD_PATH}?panel=ticket:task`)
      const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
      fireEvent.click(await within(panel).findByRole('button', { name: 'Edit description' }))
      await waitFor(() => expect(panel.querySelector(EDITOR)).toBeTruthy())
      return { panel, editor: panel.querySelector(EDITOR) as HTMLTextAreaElement }
    }
    const escape = (target: Element, extra: KeyboardEventInit & { keyCode?: number } = {}) =>
      fireEvent.keyDown(target, { key: 'Escape', code: 'Escape', keyCode: 27, ...extra })

    it('leaves only the edit when nothing was changed, and keeps the ticket open', async () => {
      const { panel, editor } = await openEditor()
      escape(editor)
      await waitFor(() => expect(panel.querySelector(EDITOR)).toBeNull())
      expect(screen.getByRole('complementary', { name: 'Ticket detail' })).toBeTruthy()
      expect(within(panel).getByRole('button', { name: 'Edit description' })).toBeTruthy()
      expect(api.updateTicket).not.toHaveBeenCalled()
    })

    it('asks before dropping a change: keep editing keeps it, discard leaves the edit and the ticket stays open', async () => {
      const { panel, editor } = await openEditor()
      fireEvent.change(editor, { target: { value: 'Saved text more' } })
      escape(editor)
      const question = await screen.findByRole('dialog', { name: 'Leave the description?' })
      fireEvent.click(within(question).getByRole('button', { name: 'Keep editing' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Leave the description?' })).toBeNull())
      expect(editor.value).toBe('Saved text more')
      escape(panel.querySelector(EDITOR)!)
      fireEvent.click(within(await screen.findByRole('dialog', { name: 'Leave the description?' })).getByRole('button', { name: 'Discard' }))
      await waitFor(() => expect(panel.querySelector(EDITOR)).toBeNull())
      expect(screen.getByRole('complementary', { name: 'Ticket detail' })).toBeTruthy()
      expect(api.updateTicket).not.toHaveBeenCalled()
    })

    it('asks before dropping a change when Escape is pressed on the Preview tab, and the ticket stays open', async () => {
      const { panel, editor } = await openEditor()
      fireEvent.change(editor, { target: { value: 'Saved text more' } })
      const edit = within(editor.closest('.description-edit') as HTMLElement)
      const preview = edit.getByRole('tab', { name: 'Preview' })
      fireEvent.click(preview)
      escape(preview)
      const question = await screen.findByRole('dialog', { name: 'Leave the description?' })
      expect(screen.getByRole('complementary', { name: 'Ticket detail' })).toBeTruthy()
      fireEvent.click(within(question).getByRole('button', { name: 'Keep editing' }))
      fireEvent.click(edit.getByRole('tab', { name: 'Write' }))
      await waitFor(() => expect((panel.querySelector(EDITOR) as HTMLTextAreaElement).value).toBe('Saved text more'))
      expect(api.updateTicket).not.toHaveBeenCalled()
    })

    it('leaves only the edit when Escape is pressed on its Save button with nothing changed', async () => {
      const { panel, editor } = await openEditor()
      escape(within(editor.closest('.description-edit') as HTMLElement).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(panel.querySelector(EDITOR)).toBeNull())
      expect(screen.getByRole('complementary', { name: 'Ticket detail' })).toBeTruthy()
      expect(api.updateTicket).not.toHaveBeenCalled()
    })

    it('keeps a written comment and the ticket when Escape is pressed in the comment box; an empty box closes the ticket', async () => {
      api.getProjectBoard.mockResolvedValue(boardOf([task, epic]))
      api.getTicket.mockResolvedValue(task)
      mount(`${BOARD_PATH}?panel=ticket:task`)
      const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
      const box = await within(panel).findByRole<HTMLTextAreaElement>('textbox', { name: 'Write a comment' })
      fireEvent.change(box, { target: { value: 'half a thought' } })
      escape(box)
      expect(screen.getByRole('complementary', { name: 'Ticket detail' })).toBeTruthy()
      expect(box.value).toBe('half a thought')
      fireEvent.change(box, { target: { value: '' } })
      escape(box)
      await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Ticket detail' })).toBeNull())
    })

    it('leaves the edit alone while an IME is composing', async () => {
      const { panel, editor } = await openEditor()
      escape(editor, { isComposing: true })
      escape(editor, { keyCode: 229 })
      expect(panel.querySelector(EDITOR)).toBeTruthy()
    })

    it('leaves the edit alone while the / menu is open, and closes the menu first', async () => {
      const { panel, editor } = await openEditor()
      editor.focus()
      fireEvent.change(editor, { target: { value: 'Saved text\n/' } })
      editor.setSelectionRange(editor.value.length, editor.value.length)
      fireEvent.input(editor)
      const section = within(editor.closest('.description-edit') as HTMLElement)
      await section.findByRole('listbox', { name: 'Commands' })
      escape(editor)
      expect(section.queryByRole('listbox')).toBeNull()
      expect(panel.querySelector(EDITOR)).toBeTruthy()
      expect(screen.queryByRole('dialog', { name: 'Leave the description?' })).toBeNull()
    })
  })

  it('does not expand or collapse the description when a link inside it is clicked', async () => {
    const descriptionMd = ['[the spec](https://example.com)', ...Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`)].join('\n\n')
    const described = { ...task, descriptionMd }
    api.getProjectBoard.mockResolvedValue(boardOf([described, epic]))
    api.getTicket.mockResolvedValue(described)
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    await waitFor(() => expect(panel.querySelector('.ticket-description-read a[href="https://example.com"]')).toBeTruthy())
    const read = panel.querySelector('.ticket-description-read') as HTMLElement
    const toggle = read.parentElement!.querySelector('.description-toggle') as HTMLElement
    fireEvent.click(panel.querySelector('.ticket-description-read a') as HTMLElement)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(within(read).getByText('Line 3'))
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  })

  it('previews a description and saves the identical Markdown against the edit revision', async () => {
    const markdown = '## Edited\n\nFirst line\nsecond line  \n'
    api.updateTicket.mockImplementationOnce(async () => {
      const saved = { ...task, descriptionMd: markdown, revisionNo: 4 }
      api.getTicket.mockResolvedValue(saved)
      return saved
    })
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    fireEvent.click(await within(panel).findByRole('button', { name: 'Edit description' }))
    const editor = await within(panel).findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' })
    const section = within(editor.closest('.description-edit') as HTMLElement)
    fireEvent.change(editor, { target: { value: markdown } })
    fireEvent.click(section.getByRole('tab', { name: 'Preview' }))
    expect(await section.findByRole('heading', { name: 'Edited' })).toBeTruthy()
    fireEvent.click(section.getByRole('tab', { name: 'Write' }))
    expect(editor.value).toBe(markdown)
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalledWith('task', { descriptionMd: markdown, expectedRevision: 3 }, expect.any(String)))
    expect(await within(panel).findByRole('heading', { name: 'Edited' })).toBeTruthy()
  })

  it('M63: a description is merged in its Editor, never sent whole over the latest; its reference is carried', async () => {
    const before = { ...task, descriptionMd: 'Base\n\nmiddle\n\nref [restricted](penfii:restricted/old-token)' }
    const latest = { ...task, revisionNo: 4, descriptionMd: 'Base\n\nmiddle (theirs)\n\nref [restricted](penfii:restricted/new-token)' }
    const merged = 'My edit\n\nmiddle (theirs)\n\nref [restricted](penfii:restricted/new-token)'
    api.getTicket.mockResolvedValue(before)
    api.updateTicket.mockImplementationOnce(async () => {
      api.getTicket.mockResolvedValue(latest)
      throw Object.assign(new Error('conflict'), { code: 'version_conflict', status: 409 })
    }).mockResolvedValueOnce({ ...latest, revisionNo: 5, descriptionMd: merged })
    mount(`${BOARD_PATH}?panel=ticket:task`)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    const draft = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' })
    fireEvent.change(draft, { target: { value: before.descriptionMd.replace('Base', 'My edit') } })
    fireEvent.keyDown(draft, { key: 'Enter', ctrlKey: true })
    const reapply = await screen.findByRole('button', { name: 'Re-apply on the latest' })
    // The banner does not send my whole description over theirs.
    expect(screen.queryByRole('button', { name: 'Re-apply on latest' })).toBeNull()
    expect(draft.value).toContain('old-token')
    fireEvent.click(reapply)
    await waitFor(() => expect(draft.value).toBe(merged))
    fireEvent.keyDown(draft, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(api.updateTicket).toHaveBeenLastCalledWith('task', { descriptionMd: merged, expectedRevision: 4 }, expect.any(String)))
  })

  it('saves a title edit against the revision that was read', async () => {
    api.updateTicket.mockResolvedValue({ ...task, title: 'Fix login now', revisionNo: 4 })
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const input = await screen.findByLabelText('Title')
    fireEvent.change(input, { target: { value: 'Fix login now' } })
    fireEvent.blur(input)
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    expect(api.updateTicket).toHaveBeenCalledWith('task', { title: 'Fix login now', expectedRevision: 3 }, expect.any(String))
  })

  it('keeps my change next to the latest value when someone saved first', async () => {
    const conflict = Object.assign(new Error('conflict'), { code: 'version_conflict', status: 409 })
    api.updateTicket.mockRejectedValueOnce(conflict)
    api.getTicket.mockImplementation((id: string) => Promise.resolve(id === 'task' ? { ...task, title: 'Fix login (theirs)', revisionNo: 4 } : epic))
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const input = (await screen.findByLabelText('Title')) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Fix login (mine)' } })
    fireEvent.blur(input)
    const banner = await screen.findByRole('alert', { name: 'Someone else changed this ticket first' })
    expect(within(banner).getByText('Fix login (mine)')).toBeTruthy()
    expect(within(banner).getByText('Fix login (theirs)')).toBeTruthy()
    expect(input.value).toBe('Fix login (mine)')
    api.updateTicket.mockResolvedValueOnce({ ...task, title: 'Fix login (mine)', revisionNo: 5 })
    fireEvent.click(within(banner).getByText('Re-apply on latest'))
    await waitFor(() => expect(api.updateTicket).toHaveBeenLastCalledWith('task', { title: 'Fix login (mine)', expectedRevision: 4 }, expect.any(String)))
  })

  it('lists activity as sentences and history as versions, opened on demand', async () => {
    api.getTicketActivity.mockResolvedValue({
      items: [{ id: 'a1', ticketId: 'task', revisionNo: 3, activityKind: 'ticket.updated', actorUserId: 'u1', actorName: 'Kyu', data: {}, occurredAt: '2026-10-19T01:00:00Z', changes: [{ field: 'priority', from: 'MEDIUM', to: 'HIGH' }] }],
      nextCursor: null,
    })
    const row = (revisionNo: number) => ({ revisionNo, actorUserId: 'u1', actorName: 'Kyu', recordedAt: '2026-10-19T01:00:00Z', changedFields: ['priority'], restoreSourceRevisionNo: null })
    api.getTicketRevisions.mockResolvedValue({ items: [row(3), row(2)], nextBefore: null })
    api.getTicketRevision.mockImplementation(async (_: string, revisionNo: number) => ({
      ...row(revisionNo), currentRevisionNo: 3, changesFromPrevious: [],
      changesToCurrent: [{ field: 'title', from: 'Old title', to: 'Fix login' }], restorable: [{ field: 'title', applicable: true, reason: null }],
      snapshot: { title: revisionNo === 2 ? 'Old title' : 'Fix login', descriptionMd: '', status: null, type: null, priority: 'MEDIUM', assignee: null, dueOn: null, labels: [], parent: null, estimate: null, schedule: null },
    }))
    api.restoreTicket.mockResolvedValue({ ...task, title: 'Old title', revisionNo: 6 })
    mount(`${BOARD_PATH}?panel=ticket:task`)
    fireEvent.click(await screen.findByRole('tab', { name: 'Activity' }))
    expect(await screen.findByText('Kyu changed the priority')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'History' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open v2' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Choose fields to restore…', hidden: true }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Title', hidden: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 selected', hidden: true }))
    await waitFor(() => expect(api.restoreTicket).toHaveBeenCalledWith('task', { expectedRevision: 3, sourceRevision: 2, fields: ['title'] }, expect.any(String)))
  })

  it('shows the not-found state for a ticket the viewer cannot see', async () => {
    api.getTicket.mockRejectedValue(Object.assign(new Error('nf'), { name: 'ApiError', status: 404, code: 'not_found' }))
    api.getProjectBoard.mockResolvedValue(boardOf([]))
    mount(`${BOARD_PATH}?panel=ticket:ghost`)
    expect(await screen.findByText(/Can't open this ticket|Could not load the ticket/)).toBeTruthy()
  })

  it('is read only for viewers', async () => {
    api.getProjectBoard.mockResolvedValue(boardOf([task, epic], false))
    mount(`${BOARD_PATH}?panel=ticket:task`)
    const panel = await screen.findByRole('complementary', { name: 'Ticket detail' })
    expect((await within(panel).findByRole('note')).textContent).toContain('Read only')
    expect(within(panel).queryByLabelText('Title')).toBeNull()
    expect((within(panel).getByLabelText('Priority') as HTMLSelectElement).disabled).toBe(true)
  })
})
