import { StrictMode } from 'react'
import { useNavigate } from 'react-router'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { claimTab, ownDraft, writeOwnDraft } from '../../app/tabDrafts'
import { holdAdoption } from '../../test/holdAdoption'
import { fixtureBoard, fixtureTicket as ticket } from './testFixtures'
import { DRAFT_TTL_MS, discardTicketDraft, findOtherTicketDraft, readTicketDraft, restorable, takeTicketDraft, ticketDraftKey, writeTicketDraft, type TicketDraft } from './ticketDraft'

const api = vi.hoisted(() => ({
  me: vi.fn(), getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), createTicket: vi.fn(), convertMarkdown: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn(),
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
  title: 'Kept title', descriptionMd: 'Kept body', kind: 'TASK', parentId: null, channelId: null, assigneeId: null, priority: 'HIGH', dueOn: null, typeId: null,
  labelIds: [], estimate: '', templateId: null, templateName: null, templateFilled: [], templateTouched: [], hadAttachments: false, updatedAt: Date.now() - 60_000, ...patch,
})

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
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
// A form removed by cleanup says "Ticket draft kept" from a timer (its unmount). Let that timer run and then take the notice
// away, or it shows in the next test (PFI-121, found with --sequence.shuffle): a 0 ms timer queued after it runs after it.
afterEach(async () => {
  cleanup()
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  act(() => dismissNotice())
})

beforeAll(async () => {
  await import('../markdown-editor/MarkdownEditor')
}, 60_000)

/** The description's editable area, named like the textarea it replaced. */
const description = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' })

/** Makes the next calls come from another tab: a tab keeps its id in sessionStorage. */
const asTab = (id: string) => {
  sessionStorage.setItem('penfii.tab.id', id)
  return claimTab()
}

// PR-M6: the form's draft is per tab, like the Doc edit draft (M52). Two tabs writing the same form keep two drafts: one tab's
// write never replaces the other tab's text, and a new tab is offered a closed tab's draft, never given it over its own.
describe('a draft per tab', () => {
  it('keeps one draft in each tab: a write in one never replaces the other', async () => {
    await asTab('tab-a')
    writeTicketDraft(KEY, draft({ title: 'AAA' }))
    await asTab('tab-b')
    expect(readTicketDraft(KEY)).toBeNull()
    writeTicketDraft(KEY, draft({ title: 'BBB' }))
    await asTab('tab-a')
    expect(readTicketDraft(KEY)?.title).toBe('AAA')
    await asTab('tab-b')
    expect(readTicketDraft(KEY)?.title).toBe('BBB')
  })

  it('offers a draft of another tab, which that tab keeps until this one takes or discards it', async () => {
    await asTab('tab-a')
    writeTicketDraft(KEY, draft({ title: 'AAA' }))
    await asTab('tab-b')
    const offered = await findOtherTicketDraft(KEY)
    expect(offered?.draft.title).toBe('AAA')
    expect(offered?.tab).toBe('tab-a')
    expect(readTicketDraft(KEY)).toBeNull()
    await takeTicketDraft(KEY, 'tab-a')
    expect(readTicketDraft(KEY)?.title).toBe('AAA')
    await asTab('tab-a')
    expect(readTicketDraft(KEY)).toBeNull()
    await asTab('tab-b')
    await discardTicketDraft(KEY, 'tab-b', localStorage.getItem(`${KEY}:tab-b`)!)
    expect(readTicketDraft(KEY)).toBeNull()
  })

  it('opens empty in a new tab and offers the other tab\'s draft: Continue takes it, and typing first hides the offer without erasing it', async () => {
    await asTab('tab-a')
    writeTicketDraft(KEY, draft({ title: 'AAA' }))
    await asTab('tab-b')
    mount()
    const title = (await screen.findByLabelText('Title *')) as HTMLInputElement
    expect(title.value).toBe('')
    const offer = await screen.findByText(/A draft from another window is kept/)
    expect(offer.textContent).toContain('AAA')
    fireEvent.click(screen.getByRole('button', { name: 'Continue that draft' }))
    await waitFor(() => expect((screen.getByLabelText('Title *') as HTMLInputElement).value).toBe('AAA'))
    expect(screen.queryByText(/A draft from another window is kept/)).toBeNull()
    expect(readTicketDraft(KEY)?.title).toBe('AAA')
  })

  it('does not put the other tab\'s draft over what was typed first', async () => {
    await asTab('tab-a')
    writeTicketDraft(KEY, draft({ title: 'AAA' }))
    await asTab('tab-b')
    mount()
    const title = (await screen.findByLabelText('Title *')) as HTMLInputElement
    fireEvent.change(title, { target: { value: 'BBB' } })
    await waitFor(() => expect(screen.queryByText(/A draft from another window is kept/)).toBeNull())
    expect((screen.getByLabelText('Title *') as HTMLInputElement).value).toBe('BBB')
    await asTab('tab-a')
    expect(readTicketDraft(KEY)?.title).toBe('AAA')
  })

  const offerFromTabA = async () => {
    await asTab('tab-a')
    writeTicketDraft(KEY, draft({ title: 'AAA' }))
    await asTab('tab-b')
    mount()
    await screen.findByText(/A draft from another window is kept/)
    return (await screen.findByLabelText('Title *')) as HTMLInputElement
  }
  const titleValue = () => (screen.getByLabelText('Title *') as HTMLInputElement).value
  /** What tab A stored after its draft was offered, in the form the app stores it. */
  const writtenSince = () => localStorage.getItem(`${KEY}:tab-a`)!.replace('"AAA"', '"AAA and more"')

  it('leaves what is typed while a draft is changing hands, and the draft', async () => {
    const title = await offerFromTabA()
    const held = holdAdoption('before')
    fireEvent.click(screen.getByRole('button', { name: 'Continue that draft' }))
    fireEvent.change(title, { target: { value: 'BBB' } })
    held.release()
    await waitFor(() => expect(held.ran()).toBe(true))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(titleValue()).toBe('BBB')
    expect(localStorage.getItem(`${KEY}:tab-a`)).toContain('AAA')
  })

  it('shows a taken draft in the same step as it becomes this tab’s, before anything can be typed over it', async () => {
    await offerFromTabA()
    const held = holdAdoption('after')
    fireEvent.click(screen.getByRole('button', { name: 'Continue that draft' }))
    await waitFor(() => expect(held.ran()).toBe(true))
    expect(titleValue()).toBe('AAA')
    held.release()
  })

  it('shows what was taken over, not the older text that was offered', async () => {
    await offerFromTabA()
    localStorage.setItem(`${KEY}:tab-a`, writtenSince())
    fireEvent.click(screen.getByRole('button', { name: 'Continue that draft' }))
    await waitFor(() => expect(titleValue()).toBe('AAA and more'))
  })

  it('does not discard text the other tab wrote after the draft was offered', async () => {
    await offerFromTabA()
    const later = writtenSince()
    localStorage.setItem(`${KEY}:tab-a`, later)
    fireEvent.click(screen.getByRole('button', { name: 'Discard that draft' }))
    expect(await screen.findByText(/AAA and more/)).toBeTruthy()
    expect(localStorage.getItem(`${KEY}:tab-a`)).toBe(later)
  })

  it('discards the offered draft only when asked', async () => {
    await asTab('tab-a')
    writeTicketDraft(KEY, draft({ title: 'AAA' }))
    await asTab('tab-b')
    mount()
    await screen.findByText(/A draft from another window is kept/)
    fireEvent.click(screen.getByRole('button', { name: 'Discard that draft' }))
    await waitFor(() => expect(screen.queryByText(/A draft from another window is kept/)).toBeNull())
    await asTab('tab-a')
    expect(readTicketDraft(KEY)).toBeNull()
  })
})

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
    expect(ownDraft(KEY)).toBeNull()
  })

  it('ignores damaged data', () => {
    writeOwnDraft(KEY, '{nope')
    expect(readTicketDraft(KEY)).toBeNull()
    writeOwnDraft(KEY, JSON.stringify({ title: 'x' }))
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
    expect(ownDraft(KEY)).toBeNull()
  })

  it('closes without asking when nothing is attached, keeps the text, and Reopen brings it back with a way to discard it', async () => {
    mount()
    const title = await screen.findByLabelText('Title *')
    fireEvent.change(title, { target: { value: 'Half written' } })
    fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'HIGH' } })
    fireEvent.keyDown(title, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(JSON.parse(ownDraft(KEY) ?? '{}')).toMatchObject({ title: 'Half written', priority: 'HIGH', hadAttachments: false })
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
    expect(ownDraft(KEY)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(ownDraft(KEY)).toBeNull())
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
    expect(ownDraft(KEY)).toBeNull()
  })

  it('removes the draft when the ticket is created', async () => {
    writeTicketDraft(KEY, draft())
    api.createTicket.mockResolvedValue(ticket({ id: 'new', key: 'PFI-009', title: 'Kept title' }))
    mount()
    await screen.findByLabelText('Title *')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(ownDraft(KEY)).toBeNull())
    // The server's own message is never added to the failure text elsewhere; success leaves nothing behind.
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(ownDraft(KEY)).toBeNull()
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
    await waitFor(() => expect(JSON.parse(ownDraft(KEY) ?? '{}').title).toBe('Keep me'))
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
    expect(JSON.parse(ownDraft(KEY) ?? '{}')).toMatchObject({ title: 'With a file', hadAttachments: true })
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
    expect(JSON.parse(ownDraft(KEY) ?? '{}').title).toBe('Left by a link')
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
    await waitFor(() => expect(JSON.parse(ownDraft(KEY) ?? '{}').title).toBe('Edited after restore'))
  })
})

describe('the description keeps its formatting', () => {
  const formatted = '## Steps\n\n- Open **settings**\n- [x] Done  \n'
  const created = () => ticket({ id: 'new', key: 'PFI-009', title: 'Kept title' })
  const sentDescription = () => (api.createTicket.mock.calls[0][1] as { descriptionMd: string }).descriptionMd

  it('restores a Markdown draft, previews it, and creates with the exact source', async () => {
    writeTicketDraft(KEY, draft({ descriptionMd: formatted }))
    api.createTicket.mockResolvedValue(created())
    mount()
    expect((await description()).value).toBe(formatted)
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(await screen.findByRole('heading', { name: 'Steps' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Write' }))
    expect((await description()).value).toBe(formatted)
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    expect(sentDescription()).toBe(formatted)
  })

  it('keeps the Markdown description in the v2 draft with its metadata', async () => {
    writeTicketDraft(KEY, draft({ descriptionMd: formatted }))
    mount()
    fireEvent.change(await screen.findByLabelText('Title *'), { target: { value: 'Edited' } })
    await waitFor(() => expect(JSON.parse(ownDraft(KEY) ?? '{}')).toMatchObject({ v: 2, markdown: formatted, title: 'Edited', savedAt: expect.any(String) }))
  })

  it('converts a legacy description through the server and keeps the same draft key', async () => {
    const descriptionDoc = { schema: 'penfii.doc', version: 1, blocks: [] }
    writeOwnDraft(KEY, JSON.stringify({ ...draft(), description: 'fallback', descriptionDoc }))
    api.convertMarkdown.mockResolvedValue({ markdown: formatted })
    api.createTicket.mockResolvedValue(created())
    renderWithProviders(<StrictMode><DetailPanelHost /></StrictMode>, { route: CREATE, path: '/w/:workspaceId/projects/:projectId/work' })
    const editor = await description()
    await waitFor(() => expect(editor.value).toBe(formatted))
    expect(api.convertMarkdown).toHaveBeenCalledTimes(1)
    expect(api.convertMarkdown).toHaveBeenCalledWith('doc_v1', descriptionDoc, 'conversation', expect.any(AbortSignal))
    expect(JSON.parse(ownDraft(KEY) ?? '{}')).toMatchObject({ v: 2, markdown: formatted, title: 'Kept title' })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    expect(sentDescription()).toBe(formatted)
  })

  it('shows the literal fallback when conversion fails and preserves the legacy draft', async () => {
    const legacy = JSON.stringify({ ...draft(), description: 'line one\nline two', descriptionDoc: { schema: 'penfii.doc', version: 1, blocks: [] } })
    writeOwnDraft(KEY, legacy)
    api.convertMarkdown.mockRejectedValue(new Error('offline'))
    mount()
    expect((await description()).value).toBe('line one\nline two')
    await screen.findByText(/The saved draft could not be converted/)
    expect((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(true)
    expect(ownDraft(KEY)).toBe(legacy)
  })

  it('starts from the chat message\'s text and remembers the message', async () => {
    sessionStorage.setItem('penfii.ticketFromChat.m1', JSON.stringify({ title: 'From chat', description: 'From chat\nsecond line' }))
    api.createTicket.mockResolvedValue(created())
    mount(`${CREATE}&newFromConv=c1&newFromMsg=m1&newFromRoot=m1`)
    expect(((await screen.findByLabelText('Title *')) as HTMLInputElement).value).toBe('From chat')
    expect((await description()).value).toBe('From chat\nsecond line')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    expect(api.createTicket.mock.calls[0][1]).toMatchObject({ descriptionMd: 'From chat\nsecond line', originMessageId: 'm1' })
    sessionStorage.clear()
  })

  it('sends empty Markdown when the description is left empty', async () => {
    api.createTicket.mockResolvedValue(created())
    mount()
    fireEvent.change(await screen.findByLabelText('Title *'), { target: { value: 'No body' } })
    await description()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createTicket).toHaveBeenCalledTimes(1))
    expect(sentDescription()).toBe('')
  })

  it('creates once on Ctrl+Enter in the description; Esc there only leaves the editor, and closing keeps the draft', async () => {
    writeTicketDraft(KEY, draft({ descriptionMd: formatted }))
    api.createTicket.mockRejectedValue(new Error('offline'))
    mount()
    const editor = await description()
    fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', keyCode: 13, ctrlKey: true })
    await screen.findByText(/we do not know whether it was done/)
    expect(api.createTicket).toHaveBeenCalledTimes(1)
    // As in the Ticket panel's editor, Esc in the text (no menu open) leaves the editor and never drops what was typed.
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(screen.getByRole('complementary', { name: 'Create ticket' })).toBeTruthy()
    // The create form's dismiss button says where it goes (X2-05): not "Cancel edit", which is the editors' word.
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
    expect(await screen.findByText('Ticket draft kept')).toBeTruthy()
    expect(JSON.parse(ownDraft(KEY) ?? '{}').markdown).toBe(formatted)
  })

  it('creates nothing when a form inside the description is submitted (the editor\'s link box)', async () => {
    api.createTicket.mockResolvedValue(created())
    mount()
    fireEvent.change(await screen.findByLabelText('Title *'), { target: { value: 'Not yet' } })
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
    writeTicketDraft(KEY, draft({ descriptionMd: formatted }))
    api.createTicket.mockResolvedValue(created())
    mount()
    expect((await description()).value).toBe(formatted)
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Description' }).value).toBe(''))
    cleanup()
    writeTicketDraft(KEY, draft({ descriptionMd: formatted }))
    mount()
    expect((await description()).value).toBe(formatted)
    fireEvent.click(screen.getByLabelText('Create another'))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText(/PFI-009/)).toBeTruthy()
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Description' }).value).toBe(''))
    expect(ownDraft(KEY)).toBeNull()
  })

  it('does not call the emptied title an error before the next Create is tried (PR-08)', async () => {
    writeTicketDraft(KEY, draft({ title: 'First one' }))
    api.createTicket.mockResolvedValue(created())
    mount()
    await description()
    fireEvent.click(screen.getByLabelText('Create another'))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText(/PFI-009/)).toBeTruthy()
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: /Title/ })
    await waitFor(() => expect(title.value).toBe(''))
    // Choosing the kind of the next one leaves the title: nothing was tried yet.
    fireEvent.blur(title)
    fireEvent.click(screen.getByRole('radio', { name: /Epic/ }))
    expect(screen.queryByText('Enter a title.')).toBeNull()
    expect(title.getAttribute('aria-invalid')).toBe('false')
    // Create is not offered without a title; trying it from the keyboard says why.
    expect((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(title, { key: 'Enter', ctrlKey: true })
    expect(await screen.findByText('Enter a title.')).toBeTruthy()
  })

  it('asks for the parent right under the kind, and finds it by key or title (PR-09)', async () => {
    api.getProjectBoard.mockResolvedValue(fixtureBoard([
      ticket({ id: 'a', key: 'PFI-001', title: 'Login flow', hierarchyKind: 'TASK', channelId: null }),
      ticket({ id: 'b', key: 'PFI-002', title: 'Export CSV', hierarchyKind: 'TASK', channelId: null }),
    ]))
    mount()
    await description()
    fireEvent.click(screen.getByRole('radio', { name: 'Subtask' }))
    const parent = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Parent' })
    // Not folded away under More properties: a subtask cannot be made without it.
    expect(parent.closest('details')).toBeNull()
    expect(screen.getByRole('radiogroup').compareDocumentPosition(parent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a parent' }), { target: { value: 'csv' } })
    expect(within(parent).queryByRole('option', { name: /PFI-001/ })).toBeNull()
    fireEvent.change(parent, { target: { value: 'b' } })
    expect(parent.value).toBe('b')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a parent' }), { target: { value: 'login' } })
    // The chosen one stays chosen while another search shows.
    expect(parent.value).toBe('b')
    expect(within(parent).getByRole('option', { name: /PFI-001/ })).toBeTruthy()
  })
})


describe('a create that is on its way', () => {
  /** Fills the title, puts the keyboard on Create and presses it; the answer comes when the test says. */
  async function press(another = false) {
    let answer: (value: unknown) => void = () => undefined
    let refuse: (reason: unknown) => void = () => undefined
    api.createTicket.mockReturnValue(new Promise((resolve, reject) => { answer = resolve; refuse = reject }))
    mount()
    const title = await screen.findByLabelText<HTMLInputElement>('Title *')
    fireEvent.change(title, { target: { value: 'first' } })
    if (another) fireEvent.click(screen.getByRole('checkbox', { name: /Create another/ }))
    const button = screen.getByRole('button', { name: 'Create' })
    button.focus()
    fireEvent.click(button)
    return { title, answer: (value: unknown) => act(async () => { answer(value) }), refuse: (reason: unknown) => act(async () => { refuse(reason) }) }
  }

  it('takes no typing in the title; refused, the text is there and the keyboard is back in it', async () => {
    const sent = await press()
    expect(sent.title.disabled).toBe(true)
    await sent.refuse(new Error('down'))
    expect(sent.title.disabled).toBe(false)
    expect(sent.title.value).toBe('first')
    expect(document.activeElement).toBe(sent.title)
  })

  it('takes no typing in the title; made, with Create another, the keyboard is in the empty title', async () => {
    const sent = await press(true)
    expect(sent.title.disabled).toBe(true)
    await sent.answer(ticket({ id: 'new', key: 'PFI-009', title: 'first' }))
    const title = screen.getByLabelText<HTMLInputElement>('Title *')
    expect(title.disabled).toBe(false)
    expect(title.value).toBe('')
    expect(document.activeElement).toBe(title)
  })
})
