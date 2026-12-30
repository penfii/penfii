import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { TicketComment } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  me: vi.fn(),
  getTicketComments: vi.fn(),
  createTicketComment: vi.fn(),
  editTicketComment: vi.fn(),
  deleteTicketComment: vi.fn(),
  createFile: vi.fn(),
  deleteFile: vi.fn(),
  getSpace: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
// What this file checks is who may edit and delete, and the edit flow: not how a body is rendered from Markdown. Building the
// Markdown pipeline the first time costs hundreds of milliseconds of the first test (and several times that on a busy machine),
// so a comment's body is shown as its text here. The renderer has its own tests (markdown/).
vi.mock('./TicketMarkdown', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./TicketMarkdown')>()),
  TicketMarkdownView: ({ source }: { source: string }) => <p>{source}</p>,
}))
// The editor is a lazy chunk: the first test that edits would load it inside the test, which is not what that test checks.
beforeAll(async () => {
  await import('../markdown-editor/MarkdownEditor')
})

import { CommentComposer, CommentList } from './CommentsTab'
import { claimTab } from '../../app/tabDrafts'
import { renderWithProviders } from '../../test/renderWithProviders'
import { RouterProvider, createMemoryRouter } from 'react-router'

function CommentsTab({ ticketId, workspaceId, projectId }: { ticketId: string; workspaceId: string; projectId?: string }) {
  return (
    <>
      <CommentList ticketId={ticketId} workspaceId={workspaceId} />
      <CommentComposer ticketId={ticketId} workspaceId={workspaceId} projectId={projectId} />
    </>
  )
}

const comment = (id: string, value: string, rights: Partial<TicketComment> = {}): TicketComment => ({
  id,
  version: 5,
  ticketId: 't1',
  authorId: 'u1',
  authorName: 'Alice',
  bodyMd: value,
  createdAt: '2026-10-29T00:00:00Z',
  editedAt: null,
  attachments: [],
  canEdit: false,
  canDelete: false,
  ...rights,
})

function view() {
  return renderWithProviders(<CommentsTab ticketId="t1" workspaceId="w1" />)
}

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
beforeEach(() => api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.com' }))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Ticket comment edit and delete', () => {
  it('offers Edit and Delete only where the server says the person may', async () => {
    api.getTicketComments.mockResolvedValue([
      comment('mine', 'mine', { canEdit: true, canDelete: true }),
      comment('moderated', 'theirs', { canDelete: true }),
      comment('plain', 'read only'),
    ])
    view()
    await screen.findByText('mine')
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(2)
  })

  it('saves an edit and marks the comment as edited', async () => {
    api.getTicketComments.mockResolvedValueOnce([comment('c1', 'before', { canEdit: true, canDelete: true })])
    api.editTicketComment.mockResolvedValue({})
    api.getTicketComments.mockResolvedValue([comment('c1', 'after', { canEdit: true, canDelete: true, editedAt: '2026-10-29T01:00:00Z' })])
    view()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Edit' }), { target: { value: 'after' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editTicketComment).toHaveBeenCalledWith('t1', 'c1', 'after', 5, []))
    expect(await screen.findByText('after')).toBeTruthy()
    expect(screen.getByText(/edited/)).toBeTruthy()
  })

  it('asks before Escape drops a changed edit, and leaves an unchanged one at once', async () => {
    api.getTicketComments.mockResolvedValue([comment('c1', 'before', { canEdit: true })])
    view()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Edit' })
    fireEvent.change(box, { target: { value: 'changed' } })
    fireEvent.keyDown(box, { key: 'Escape', code: 'Escape', keyCode: 27 })
    const question = await screen.findByRole('dialog', { name: 'Leave the comment edit?' })
    fireEvent.click(within(question).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Leave the comment edit?' })).toBeNull())
    expect(box.value).toBe('changed')
    fireEvent.keyDown(box, { key: 'Escape', code: 'Escape', keyCode: 27 })
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Leave the comment edit?' })).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull())
    expect(api.editTicketComment).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    fireEvent.keyDown(await screen.findByRole('textbox', { name: 'Edit' }), { key: 'Escape', code: 'Escape', keyCode: 27 })
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('M63: keeps a stale edit as written; re-applying it carries the reference as the newer token', async () => {
    const initial = 'a\n\nb\n\nref [restricted](penfii:restricted/old-token)'
    api.getTicketComments.mockResolvedValueOnce([comment('c1', initial, { canEdit: true })])
    api.getTicketComments.mockResolvedValue([comment('c1', 'a\n\nb latest\n\nref [restricted](penfii:restricted/new-token)', { canEdit: true, version: 6 })])
    api.editTicketComment.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale')).mockResolvedValueOnce({})
    view()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Edit' })
    fireEvent.change(box, { target: { value: initial.replace('a', 'a mine') } })
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    const reapply = await screen.findByRole('button', { name: 'Re-apply on the latest' })
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(box.value).toContain('old-token')
    fireEvent.click(reapply)
    const merged = 'a mine\n\nb latest\n\nref [restricted](penfii:restricted/new-token)'
    await waitFor(() => expect(box.value).toBe(merged))
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(api.editTicketComment).toHaveBeenLastCalledWith('t1', 'c1', merged, 6, []))
  })

  it('deletes only after the person confirms', async () => {
    api.getTicketComments.mockResolvedValue([comment('c1', 'bye', { canDelete: true })])
    api.deleteTicketComment.mockResolvedValue(undefined)
    view()
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))
    expect(api.deleteTicketComment).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Delete')!)
    await waitFor(() => expect(api.deleteTicketComment).toHaveBeenCalledWith('t1', 'c1'))
  })

  it('says so when the change is refused', async () => {
    api.getTicketComments.mockResolvedValue([comment('c1', 'x', { canEdit: true })])
    api.editTicketComment.mockRejectedValue(new Error('403'))
    view()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Edit' }), { target: { value: 'changed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    // The box and what was typed in it stay for another try.
    expect((screen.getByRole('textbox', { name: 'Edit' }) as HTMLTextAreaElement).value).toBe('changed')
  })
})

describe('Ticket comment list when long', () => {
  const many = Array.from({ length: 9 }, (_, i) => comment(`c${String(i + 1)}`, `comment ${String(i + 1)}`, { createdAt: `2026-10-29T0${String(i)}:00:00Z`, authorId: i >= 6 ? 'u2' : 'u1' }))

  it('shows the newest five and folds the earlier ones behind a button', async () => {
    api.me.mockResolvedValue({ id: 'me' })
    api.getTicketComments.mockResolvedValue(many)
    view()
    expect(await screen.findByText('comment 9')).toBeTruthy()
    expect(screen.queryByText('comment 4')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show 4 earlier comments' }))
    expect(await screen.findByText('comment 1')).toBeTruthy()
  })

  it('marks where comments by others since the last visit begin, and never counts my own', async () => {
    api.me.mockResolvedValue({ id: 'u1' })
    localStorage.setItem('penfii.ticketSeen.t1', '2026-10-29T05:30:00Z')
    api.getTicketComments.mockResolvedValue(many)
    view()
    // u1 is me: only the u2 comments after the stored time count.
    expect((await screen.findByRole('separator')).textContent).toBe('3 new comments from here')
  })

  it('shows no marker the first time a Ticket is opened', async () => {
    api.me.mockResolvedValue({ id: 'me' })
    api.getTicketComments.mockResolvedValue(many)
    view()
    await screen.findByText('comment 9')
    expect(screen.queryByRole('separator')).toBeNull()
  })
})

describe('Leaving a changed comment edit through the history (PFI-049)', () => {
  beforeEach(() => claimTab())
  it('asks on Back as Escape does; Keep editing keeps the panel and the text, Discard goes back', async () => {
    api.getTicketComments.mockResolvedValue([comment('c1', 'before', { canEdit: true })])
    const panel = '/w/w1/projects/p/work?panel=ticket%3At1'
    const router = createMemoryRouter([{ path: '/w/:workspaceId/projects/:projectId/work', element: <CommentsTab ticketId="t1" workspaceId="w1" /> }], { initialEntries: ['/w/w1/projects/p/work', panel], initialIndex: 1 })
    renderWithProviders(<RouterProvider router={router} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Edit' })
    fireEvent.change(box, { target: { value: 'changed' } })
    void router.navigate(-1)
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Leave the comment edit?' })).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Leave the comment edit?' })).toBeNull())
    expect(router.state.location.search).toBe('?panel=ticket%3At1')
    expect(box.value).toBe('changed')
    void router.navigate(-1)
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Leave the comment edit?' })).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(router.state.location.search).toBe(''))
    expect(api.editTicketComment).not.toHaveBeenCalled()
    // PFI-307: what was discarded is gone from this browser too, and the edit with it (an open one would write it again).
    expect(Object.keys(localStorage).filter((key) => key.startsWith('penfii.keptEdit.'))).toEqual([])
    expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull()
  })
})

describe('Ticket comment into an archived Project (PFI-178)', () => {
  const space = (archivedAt: string | null) => ({ teams: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [], canManage: true, archivedAt }], channels: [], dms: [] })
  const archivedLine = /archived/i

  it('says the Project is archived, then drops the line once the Project is active again, keeping the text and the button', async () => {
    api.getTicketComments.mockResolvedValue([])
    api.createTicketComment.mockRejectedValueOnce(new ApiError(409, 'project_archived', 'archived'))
    // The list is read again after the refusal; it answers only when the test lets it, so the line is seen first.
    let answer: (value: ReturnType<typeof space>) => void = () => undefined
    api.getSpace.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderWithProviders(<CommentsTab ticketId="t1" workspaceId="w1" projectId="p1" />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'Write a comment' }), { target: { value: 'kept text' } })
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(archivedLine)
    // An authoritative list that says the Project is active ends the warning.
    answer(space(null))
    await waitFor(() => expect(screen.queryByText(archivedLine)).toBeNull())
    expect((screen.getByRole('textbox', { name: 'Write a comment' }) as HTMLTextAreaElement).value).toBe('kept text')
    expect((screen.getByRole('button', { name: 'Comment' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps the line while the Project list still says it is archived, and keeps an ordinary save error', async () => {
    api.getTicketComments.mockResolvedValue([])
    api.createTicketComment.mockRejectedValueOnce(new ApiError(409, 'project_archived', 'archived'))
    api.getSpace.mockResolvedValue(space('2026-12-01T00:00:00Z'))
    renderWithProviders(<CommentsTab ticketId="t1" workspaceId="w1" projectId="p1" />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'Write a comment' }), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(archivedLine)
    await waitFor(() => expect(api.getSpace).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.getByRole('alert').textContent).toMatch(archivedLine)
    api.createTicketComment.mockRejectedValueOnce(new ApiError(500, 'internal', 'boom'))
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/we do not know whether it was done/))
  })
})

// PFI-266: full storage and a server that is away refuse a save; what was typed is not lost.
describe('Ticket comment the server cannot save', () => {
  it.each([[507, 'storage_full'], [503, 'db_unavailable']])('keeps the text when the post answers %i', async (status, code) => {
    api.getTicketComments.mockResolvedValue([])
    api.createTicketComment.mockRejectedValue(new ApiError(status, code, 'refused'))
    renderWithProviders(<CommentsTab ticketId="t1" workspaceId="w1" projectId="p1" />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'Write a comment' }), { target: { value: 'kept text' } })
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect((screen.getByRole('textbox', { name: 'Write a comment' }) as HTMLTextAreaElement).value).toBe('kept text')
    expect((screen.getByRole('button', { name: 'Comment' }) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('Ticket comment offline (SI-11)', () => {
  function setOnline(value: boolean) {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value })
    window.dispatchEvent(new Event(value ? 'online' : 'offline'))
  }
  afterEach(() => setOnline(true))

  it('a comment refused while offline is not left as a failure once the connection is back; the text stays', async () => {
    api.getTicketComments.mockResolvedValue([])
    api.createTicketComment.mockRejectedValueOnce(new ApiError(0, 'offline', 'You are offline'))
    view()
    const box = await screen.findByRole('textbox', { name: 'Write a comment' })
    fireEvent.change(box, { target: { value: 'kept while offline' } })
    setOnline(false)
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not post the comment/)
    setOnline(true)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect((screen.getByRole('textbox', { name: 'Write a comment' }) as HTMLTextAreaElement).value).toBe('kept while offline')
  })

  it('a failure the server gave stays after reconnecting', async () => {
    api.getTicketComments.mockResolvedValue([])
    api.createTicketComment.mockRejectedValueOnce(new ApiError(500, 'internal', 'boom'))
    view()
    fireEvent.change(await screen.findByRole('textbox', { name: 'Write a comment' }), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    await screen.findByRole('alert')
    setOnline(false)
    setOnline(true)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(screen.getByRole('alert')).toBeTruthy()
  })
})

describe('a link to one comment (a mention\'s Inbox row or push)', () => {
  it('unfolds the older comments, puts the keyboard on that comment and drops the parameter', async () => {
    api.getTicketComments.mockResolvedValue(Array.from({ length: 30 }, (_, at) => comment(`c${String(at)}`, `number ${String(at)}`)))
    const router = createMemoryRouter([{ path: '/work', element: <CommentList ticketId="t1" workspaceId="w1" /> }], { initialEntries: ['/work?panel=ticket:t1&comment=c0'] })
    renderWithProviders(<RouterProvider router={router} />)
    const first = await screen.findByText('number 0')
    await waitFor(() => expect(document.activeElement).toBe(first.closest('li')))
    await waitFor(() => expect(router.state.location.search).toBe('?panel=ticket%3At1'))
  })
})

describe('after a comment is posted (PFI-362)', () => {
  it('brings the new comment into view and keeps the focus in the box', async () => {
    const seen: string[] = []
    const scroll = vi.fn(function (this: Element) { seen.push(this.getAttribute('data-comment-id') ?? '') })
    Element.prototype.scrollIntoView = scroll
    api.getTicketComments.mockResolvedValueOnce([]).mockResolvedValue([comment('new', 'hello')])
    api.createTicketComment.mockResolvedValue(comment('new', 'hello'))
    view()
    const box = await screen.findByRole('textbox')
    fireEvent.change(box, { target: { value: 'hello' } })
    const button = screen.getByRole('button', { name: 'Comment' })
    button.focus()
    fireEvent.click(button)
    await waitFor(() => expect(seen).toContain('new'))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')))
  })
})

describe('a posted comment the list draws late (PFI-362)', () => {
  /** The list is mounted on demand, so that the box has done its part before the new row is there. */
  function LateList() {
    const [drawn, setDrawn] = useState(false)
    return (
      <>
        <button type="button" onClick={() => setDrawn(true)}>draw the list</button>
        {drawn ? <CommentList ticketId="t1" workspaceId="w1" /> : null}
        <CommentComposer ticketId="t1" workspaceId="w1" />
      </>
    )
  }

  async function postBeforeTheRow() {
    const seen: string[] = []
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) { seen.push(this.getAttribute('data-comment-id') ?? '') })
    api.getTicketComments.mockResolvedValue([comment('new', 'hello')])
    api.createTicketComment.mockResolvedValue(comment('new', 'hello'))
    renderWithProviders(<LateList />)
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'hello' } })
    const button = screen.getByRole('button', { name: 'Comment' })
    button.focus()
    fireEvent.click(button)
    // The focus back in the box says that the box has done its part.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')))
    expect(seen).toEqual([])
    return seen
  }

  async function draw() {
    fireEvent.click(screen.getByRole('button', { name: 'draw the list' }))
    await screen.findByText('hello', { selector: 'li p' })
  }

  it('is brought into view when it appears', async () => {
    const seen = await postBeforeTheRow()
    await draw()
    await waitFor(() => expect(seen).toContain('new'))
  })

  it('leaves the page alone when the person acted meanwhile', async () => {
    const seen = await postBeforeTheRow()
    fireEvent.wheel(window)
    await draw()
    expect(seen).not.toContain('new')
  })

  it('stops waiting when the box goes away', async () => {
    const gone = vi.spyOn(MutationObserver.prototype, 'disconnect')
    await postBeforeTheRow()
    const before = gone.mock.calls.length
    cleanup()
    expect(gone.mock.calls.length).toBeGreaterThan(before)
    gone.mockRestore()
  })
})

describe('the posted comment while sizes change (PFI-362)', () => {
  let resized: () => void = () => undefined
  let observing = false
  beforeEach(() => {
    observing = false
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized = () => { if (observing) callback() } }
      observe() { observing = true }
      unobserve() {}
      disconnect() { observing = false }
    })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  async function post() {
    const blocks: unknown[] = []
    Element.prototype.scrollIntoView = vi.fn(function (this: Element, to?: boolean | ScrollIntoViewOptions) {
      if (this.getAttribute('data-comment-id') === 'new') blocks.push((to as ScrollIntoViewOptions).block)
    })
    api.getTicketComments.mockResolvedValueOnce([]).mockResolvedValue([comment('new', 'hello')])
    api.createTicketComment.mockResolvedValue(comment('new', 'hello'))
    view()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    await waitFor(() => expect(blocks.length).toBeGreaterThan(0))
    return blocks
  }

  it('brings it into view again until the person does something', async () => {
    const blocks = await post()
    const before = blocks.length
    resized()
    expect(blocks.length).toBe(before + 1)
    fireEvent.wheel(window)
    resized()
    expect(blocks.length).toBe(before + 1)
  })

  it('starts it below the section tabs that stay on top, and a wheel turn stops the scroll that is on its way', async () => {
    const stopped = vi.fn()
    Element.prototype.scrollTo = stopped as never
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(46)
    const margins: string[] = []
    Element.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) { margins.push(this.style.scrollMarginTop) })
    api.getTicketComments.mockResolvedValueOnce([]).mockResolvedValue([comment('new', 'hello')])
    api.createTicketComment.mockResolvedValue(comment('new', 'hello'))
    renderWithProviders(
      <div data-testid="panel" style={{ overflowY: 'auto' }}>
        <section className="ticket-section">
          <div className="tabs" style={{ position: 'sticky' }} />
          <CommentsTab ticketId="t1" workspaceId="w1" />
        </section>
      </div>,
    )
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    await waitFor(() => expect(margins.at(-1)).toBe('46px'))
    expect(stopped).not.toHaveBeenCalled()
    fireEvent.wheel(window)
    expect(stopped.mock.contexts).toEqual([screen.getByTestId('panel')])
    expect(stopped.mock.calls[0]![0]).toMatchObject({ behavior: 'instant' })
    fireEvent.wheel(window)
    expect(stopped).toHaveBeenCalledTimes(1)
    height.mockRestore()
    Reflect.deleteProperty(Element.prototype, 'scrollTo')
  })

  it('shows the start of a comment taller than the panel', async () => {
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ height: 5000 } as DOMRect)
    const blocks = await post()
    expect(blocks.at(-1)).toBe('start')
    rect.mockRestore()
  })
})

describe('a slow send, and a person who went on meanwhile (PFI-362)', () => {
  it('leaves the focus and the page where they are', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    let arrive: (value: TicketComment) => void = () => undefined
    api.getTicketComments.mockResolvedValueOnce([]).mockResolvedValue([comment('new', 'hello')])
    api.createTicketComment.mockReturnValue(new Promise<TicketComment>((resolve) => { arrive = resolve }))
    renderWithProviders(<><input aria-label="elsewhere" /><CommentsTab ticketId="t1" workspaceId="w1" /></>)
    fireEvent.change(await screen.findByRole('textbox', { name: /comment/i }), { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    const other = screen.getByRole('textbox', { name: 'elsewhere' })
    other.focus()
    arrive(comment('new', 'hello'))
    await screen.findByText('hello', { selector: 'li p' })
    await waitFor(() => expect((screen.getByRole('textbox', { name: /comment/i }) as HTMLTextAreaElement).value ?? '').toBe(''))
    expect(document.activeElement).toBe(other)
    expect(scroll).not.toHaveBeenCalled()
  })
})
