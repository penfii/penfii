import { StrictMode } from 'react'
import { useNavigate } from 'react-router'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureBoard, fixtureTicket as ticket } from './testFixtures'
import { DRAFT_TTL_MS, readTicketDraft, restorable, ticketDraftKey, writeTicketDraft, type TicketDraft } from './ticketDraft'
import { textToDocContent } from './ticketDescriptionContent'

const api = vi.hoisted(() => ({
  me: vi.fn(), getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), createTicket: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn(),
}))
const transfers = vi.hoisted(() => ({ putFile: vi.fn() }))
vi.mock('../../api', () => ({ api }))
vi.mock('../files/upload', () => transfers)

import { DetailPanelHost } from './testHost'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'

const PATH = '/w/w/projects/p/work'
const CREATE = `${PATH}?panel=ticket-new&newProject=p`
const KEY = ticketDraftKey('u1', 'w', 'p', {})

function mount(route = CREATE) {
  // The router here is in memory; "Reopen" builds its URL from the address bar, as it does in the browser.
  window.history.replaceState({}, '', PATH)
  return renderWithProviders(<><DetailPanelHost /><NoticeHost /></>, { route, path: '/w/:workspaceId/projects/:projectId/work' })
}

const draft = (patch: Partial<TicketDraft> = {}): TicketDraft => ({
  title: 'Kept title', description: textToDocContent('Kept body'), kind: 'TASK', parentId: null, channelId: null, assigneeId: null, priority: 'HIGH', dueOn: null, typeId: null,
  labelIds: [], estimate: '', hadAttachments: false, updatedAt: Date.now() - 60_000, ...patch,
})

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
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
  api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
  api.createFile.mockResolvedValue({ id: 'f1' })
  api.deleteFile.mockResolvedValue(undefined)
  transfers.putFile.mockImplementation(() => ({ done: Promise.resolve({ state: 'AVAILABLE', mime: 'text/plain' }), abort: vi.fn() }))
})
afterEach(() => { act(() => dismissNotice()); cleanup() })

// The form loads the description editor (BlockNote) lazily; the first import in a test worker can be slow on a slow
// file system, so it is loaded here, outside the steps under test (as the Ticket panel's tests do).
beforeAll(async () => {
  await import('./TicketDescriptionEditor')
}, 60_000)

/** The description's editable area, named like the textarea it replaced. */
const description = () => screen.findByRole('textbox', { name: 'Description' })

describe('the draft store', () => {
  it('keeps a draft per person, Workspace, Project and origin', () => {
    expect(ticketDraftKey('u1', 'w', 'p', {})).toBe('penfii.ticketDraft.v1:u1:w:p:project')
    expect(ticketDraftKey('u1', 'w', 'p', { parentId: 't9' })).toBe('penfii.ticketDraft.v1:u1:w:p:parent:t9')
    expect(ticketDraftKey('u1', 'w', 'p', { messageId: 'm1', parentId: 't9' })).toBe('penfii.ticketDraft.v1:u1:w:p:chat:m1')
    expect(new Set([ticketDraftKey('u1', 'w', 'p', {}), ticketDraftKey('u2', 'w', 'p', {}), ticketDraftKey('u1', 'w2', 'p', {}), ticketDraftKey('u1', 'w', 'p2', {})]).size).toBe(4)
  })

  it('drops a draft that has not been edited for 14 days when it is read', () => {
    const now = Date.now()
    writeTicketDraft(KEY, draft({ updatedAt: now - DRAFT_TTL_MS + 1000 }))
    expect(readTicketDraft(KEY, now)?.title).toBe('Kept title')
    writeTicketDraft(KEY, draft({ updatedAt: now - DRAFT_TTL_MS - 1000 }))
    expect(readTicketDraft(KEY, now)).toBeNull()
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('ignores damaged data', () => {
    localStorage.setItem(KEY, '{nope')
    expect(readTicketDraft(KEY)).toBeNull()
    localStorage.setItem(KEY, JSON.stringify({ title: 'x' }))
    expect(readTicketDraft(KEY)).toBeNull()
  })

  it('leaves out values that no longer exist and says so', () => {
    const valid = { labelIds: new Set(['l1']), memberIds: new Set(['u1']), typeIds: new Set<string>(), ticketIds: new Set<string>(), channelIds: new Set<string>() }
    const kept = restorable(draft({ labelIds: ['l1', 'gone'], assigneeId: 'u1' }), valid)
    expect(kept.dropped).toBe(true)
    expect(kept.draft.labelIds).toEqual(['l1'])
    expect(kept.draft.assigneeId).toBe('u1')
    const lost = restorable(draft({ assigneeId: 'x', parentId: 'p9', channelId: 'c9', typeId: 't9' }), valid)
    expect([lost.draft.assigneeId, lost.draft.parentId, lost.draft.channelId, lost.draft.typeId]).toEqual([null, null, null, null])
    expect(restorable(draft(), valid).dropped).toBe(false)
  })
})

describe('the create form keeps what was typed', () => {
  it('closes an empty form at once, with no notice and nothing kept', async () => {
    mount()
    await screen.findByLabelText('Title *')
    fireEvent.keyDown(screen.getByLabelText('Title *'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(screen.queryByText('Ticket draft kept')).toBeNull()
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('closes without asking when nothing is attached, keeps the text, and Reopen brings it back with a way to discard it', async () => {
    mount()
    const title = await screen.findByLabelText('Title *')
    fireEvent.change(title, { target: { value: 'Half written' } })
    fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'HIGH' } })
    fireEvent.keyDown(title, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}')).toMatchObject({ title: 'Half written', priority: 'HIGH', hadAttachments: false })
    const notice = screen.getByText('Ticket draft kept')
    expect(notice).toBeTruthy()
    fireEvent.click(within(notice.closest('[role]') as HTMLElement).getByRole('button', { name: 'Reopen' }))
    const again = (await screen.findByLabelText('Title *')) as HTMLInputElement
    expect(again.value).toBe('Half written')
    expect((screen.getByLabelText('Priority') as HTMLSelectElement).value).toBe('HIGH')
    expect(within(screen.getByRole('complementary', { name: 'Create ticket' })).getByRole('status').textContent).toContain('Restored the draft you were writing')
    expect(document.activeElement).toBe(again)
    // Discard asks first; "Keep writing" is the safe answer and has the first focus.
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
    const dialog = await screen.findByRole('dialog')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Keep writing' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep writing' }))
    expect(localStorage.getItem(KEY)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull())
    expect((screen.getByLabelText('Title *') as HTMLInputElement).value).toBe('')
    expect(within(screen.getByRole('complementary', { name: 'Create ticket' })).queryByRole('status')).toBeNull()
  })

  it('restores a kept draft when the form opens, and not another Project, origin or person', async () => {
    writeTicketDraft(KEY, draft({ labelIds: ['l1', 'deleted'], hadAttachments: true }))
    writeTicketDraft(ticketDraftKey('u2', 'w', 'p', {}), draft({ title: 'Someone else' }))
    writeTicketDraft(ticketDraftKey('u1', 'w', 'p', { parentId: 't9' }), draft({ title: 'Other origin' }))
    mount()
    const title = (await screen.findByLabelText('Title *')) as HTMLInputElement
    expect(title.value).toBe('Kept title')
    expect((await description()).textContent).toBe('Kept body')
    const status = within(screen.getByRole('complementary', { name: 'Create ticket' })).getByRole('status').textContent ?? ''
    expect(status).toContain('Attachments are not kept in a draft')
    expect(status).toContain('Some properties could not be restored.')
    // No file card is drawn as if the files were back.
    expect(screen.queryByText('a.txt')).toBeNull()
  })

  it('does not restore a draft older than 14 days', async () => {
    writeTicketDraft(KEY, draft({ updatedAt: Date.now() - DRAFT_TTL_MS - 5000 }))
    mount()
    expect(((await screen.findByLabelText('Title *')) as HTMLInputElement).value).toBe('')
    expect(within(screen.getByRole('complementary', { name: 'Create ticket' })).queryByRole('status')).toBeNull()
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('removes the draft when the ticket is created', async () => {
    writeTicketDraft(KEY, draft())
    api.createTicket.mockResolvedValue(ticket({ id: 'new', key: 'PFI-009', title: 'Kept title' }))
    mount()
    await screen.findByLabelText('Title *')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull())
    // The server's own message is never added to the failure text elsewhere; success leaves nothing behind.
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('keeps the draft when creating fails, without showing the server message', async () => {
    const { ApiError } = await import('@penfii/api-client')
    api.createTicket.mockRejectedValue(new ApiError(400, 'validation', 'title is invalid'))
    mount()
    const title = await screen.findByLabelText('Title *')
    fireEvent.change(title, { target: { value: 'Keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    const alert = await screen.findByText(/Could not create the ticket/)
    expect(alert.textContent).not.toContain('title is invalid')
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').title).toBe('Keep me'))
  })
})

describe('closing with files attached', () => {
  async function attach() {
    mount()
    const title = await screen.findByLabelText('Title *')
    fireEvent.change(title, { target: { value: 'With a file' } })
    const zone = (await description()).closest('.file-drop')!
    fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } })
    await screen.findByText('a.txt')
    return title
  }

  it('asks before Esc closes, keeps everything on "Keep writing", and keeps only the text on "Close"', async () => {
    const title = await attach()
    fireEvent.keyDown(title, { key: 'Escape' })
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Attachments are not kept')).toBeTruthy()
    expect(dialog.textContent).toContain('Closing removes the files you attached (1).')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Keep writing' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep writing' }))
    expect((screen.getByLabelText('Title *') as HTMLInputElement).value).toBe('With a file')
    expect(screen.getByText('a.txt')).toBeTruthy()
    expect(screen.getByRole('complementary', { name: 'Create ticket' })).toBeTruthy()
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Create ticket' })).getAllByRole('button', { name: 'Close' })[0])
    fireEvent.click(within(await screen.findByRole('dialog')).getByText('Close', { selector: 'button.btn' }))
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}')).toMatchObject({ title: 'With a file', hadAttachments: true })
    expect(screen.getByText('Ticket draft kept. Attachments were not kept.')).toBeTruthy()
    // The files go with the form, as before.
    await waitFor(() => expect(api.deleteFile).toHaveBeenCalledWith('f1'))
  })

  it('does not ask when only failed uploads are attached', async () => {
    transfers.putFile.mockImplementation(() => ({ done: Promise.resolve({ state: 'REJECTED', mime: null }), abort: vi.fn() }))
    mount()
    const title = await screen.findByLabelText('Title *')
    fireEvent.change(title, { target: { value: 'x' } })
    const zone = (await description()).closest('.file-drop')!
    fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'bad.txt', { type: 'text/plain' })] } })
    await screen.findByText('bad.txt')
    await waitFor(() => expect(within(screen.getByRole('complementary', { name: 'Create ticket' })).getAllByRole('alert').length).toBeGreaterThan(0))
    fireEvent.keyDown(title, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('the panel going away by itself', () => {
  function Away() {
    const navigate = useNavigate()
    return <button type="button" onClick={() => void navigate(PATH)}>elsewhere</button>
  }

  it('says the draft is kept when a navigation (the browser\'s Back, a link) removes the panel', async () => {
    window.history.replaceState({}, '', PATH)
    renderWithProviders(<><DetailPanelHost /><NoticeHost /><Away /></>, { route: CREATE, path: '/w/:workspaceId/projects/:projectId/work' })
    fireEvent.change(await screen.findByLabelText('Title *'), { target: { value: 'Left by a link' } })
    fireEvent.click(screen.getByRole('button', { name: 'elsewhere' }))
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(await screen.findByText('Ticket draft kept')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').title).toBe('Left by a link')
  })

  it('under React\'s development double mount, a restored draft gets no notice and keeps saving edits', async () => {
    writeTicketDraft(KEY, draft())
    window.history.replaceState({}, '', PATH)
    renderWithProviders(<StrictMode><DetailPanelHost /><NoticeHost /></StrictMode>, { route: CREATE, path: '/w/:workspaceId/projects/:projectId/work' })
    const title = (await screen.findByLabelText('Title *')) as HTMLInputElement
    expect(title.value).toBe('Kept title')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(screen.queryByText('Ticket draft kept')).toBeNull()
    fireEvent.change(title, { target: { value: 'Edited after restore' } })
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').title).toBe('Edited after restore'))
  })
})

describe('the description keeps its formatting', () => {
  const text = (value: string, styles: Record<string, boolean> = {}) => ({ type: 'text', text: value, styles })
  const formatted = {
    schema: 'penfii.doc' as const,
    version: 1 as const,
    blocks: [
      { id: 'b1', type: 'heading', props: { level: 2 }, content: [text('Steps')], children: [] },
      { id: 'b2', type: 'bulletListItem', props: {}, content: [text('Open '), text('settings', { bold: true })], children: [] },
      { id: 'b3', type: 'checkListItem', props: { checked: true }, content: [text('Done')], children: [] },
    ],
  }
  const created = () => ticket({ id: 'new', key: 'PFI-009', title: 'Kept title' })
  const sentDescription = () => (api.createTicket.mock.calls[0][1] as { description?: { blocks: Array<{ type: string; content: unknown[] }> } }).description

  it('restores a formatted draft as it was written and creates the Ticket with that formatting', async () => {
    writeTicketDraft(KEY, draft({ description: formatted }))
    api.createTicket.mockResolvedValue(created())
    mount()
    const editor = await description()
    expect(editor.querySelector('h2')?.textContent).toBe('Steps')
    expect(editor.querySelector('strong')?.textContent).toBe('settings')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    const sent = sentDescription()
    expect(sent).toMatchObject({ schema: 'penfii.doc', version: 1 })
    expect(sent?.blocks.map((block) => block.type)).toEqual(['heading', 'bulletListItem', 'checkListItem'])
    expect(sent?.blocks[1].content).toEqual([text('Open '), text('settings', { bold: true })])
  })

  it('keeps the formatted description in the draft, with its plain text beside it for an older build', async () => {
    writeTicketDraft(KEY, draft({ description: formatted }))
    mount()
    fireEvent.change(await screen.findByLabelText('Title *'), { target: { value: 'Edited' } })
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').title).toBe('Edited'))
    const stored = JSON.parse(localStorage.getItem(KEY) ?? '{}') as { description: unknown; descriptionDoc: { blocks: Array<{ type: string }> } }
    expect(stored.description).toBe('Steps\nOpen settings\nDone')
    expect(stored.descriptionDoc.blocks.map((block) => block.type)).toEqual(['heading', 'bulletListItem', 'checkListItem'])
  })

  it('opens a draft kept before descriptions had formatting as one paragraph per line', async () => {
    const { description: _text, ...rest } = draft()
    localStorage.setItem(KEY, JSON.stringify({ ...rest, description: 'line one\nline two' }))
    api.createTicket.mockResolvedValue(created())
    mount()
    const editor = await description()
    expect([...editor.querySelectorAll('p')].map((node) => node.textContent)).toEqual(['line one', 'line two'])
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    expect(sentDescription()).toEqual(textToDocContent('line one\nline two'))
  })

  it('starts from the chat message\'s text and remembers the message', async () => {
    sessionStorage.setItem('penfii.ticketFromChat.m1', JSON.stringify({ title: 'From chat', description: 'From chat\nsecond line' }))
    api.createTicket.mockResolvedValue(created())
    mount(`${CREATE}&newFromConv=c1&newFromMsg=m1&newFromRoot=m1`)
    expect(((await screen.findByLabelText('Title *')) as HTMLInputElement).value).toBe('From chat')
    expect([...(await description()).querySelectorAll('p')].map((node) => node.textContent)).toEqual(['From chat', 'second line'])
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    expect(api.createTicket.mock.calls[0][1]).toMatchObject({ description: textToDocContent('From chat\nsecond line'), originMessageId: 'm1' })
    sessionStorage.clear()
  })

  it('sends no description when it is left empty', async () => {
    api.createTicket.mockResolvedValue(created())
    mount()
    fireEvent.change(await screen.findByLabelText('Title *'), { target: { value: 'No body' } })
    await description()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    expect(sentDescription()).toBeUndefined()
  })

  it('creates once on Ctrl+Enter in the description; Esc there only leaves the editor, and closing keeps the draft', async () => {
    writeTicketDraft(KEY, draft({ description: formatted }))
    api.createTicket.mockRejectedValue(new Error('offline'))
    mount()
    const editor = await description()
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', keyCode: 13, ctrlKey: true })
    await screen.findByText(/Could not create the ticket/)
    expect(api.createTicket).toHaveBeenCalledTimes(1)
    // As in the Ticket panel's editor, Esc in the text (no menu open) leaves the editor and never drops what was typed.
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(screen.getByRole('complementary', { name: 'Create ticket' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(await screen.findByText('Ticket draft kept')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').descriptionDoc.blocks[0].type).toBe('heading')
  })

  it('creates nothing when a form inside the description is submitted (the editor\'s link box)', async () => {
    api.createTicket.mockResolvedValue(created())
    mount()
    fireEvent.change(await screen.findByLabelText('Title *'), { target: { value: 'Not yet' } })
    // BlockNote's link box is a <form> of its own whose submit handler does not stop the event: React carries it on to
    // every form handler above it. Its place in the editor is stood in for by a form put there directly.
    const inner = document.createElement('form')
    ;(await description()).closest('.create-description')!.append(inner)
    // The submit handler reaches the API call synchronously, so both checks are made right after the event: no wait
    // that a slower path could outlast.
    fireEvent.submit(inner)
    expect(api.createTicket).not.toHaveBeenCalled()
    inner.remove()
    // The same synchronous check sees the form's own submit create, so the one above cannot pass by being too early.
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(api.createTicket).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
  })

  it('starts the description over after Discard and after Create another', async () => {
    writeTicketDraft(KEY, draft({ description: formatted }))
    api.createTicket.mockResolvedValue(created())
    mount()
    expect((await description()).querySelector('h2')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Description' }).querySelector('h2')).toBeNull())
    cleanup()
    writeTicketDraft(KEY, draft({ description: formatted }))
    mount()
    expect((await description()).querySelector('h2')).not.toBeNull()
    fireEvent.click(screen.getByLabelText('Create another'))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText(/PFI-009/)).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Description' }).textContent).toBe(''))
    expect(localStorage.getItem(KEY)).toBeNull()
  })
})
