import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { TicketComment } from '@penfii/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  me: vi.fn(),
  getTicketComments: vi.fn(),
  createTicketComment: vi.fn(),
  editTicketComment: vi.fn(),
  deleteTicketComment: vi.fn(),
  getDocComments: vi.fn(),
  createDocComment: vi.fn(),
  editDocComment: vi.fn(),
  deleteDocComment: vi.fn(),
  searchDirectory: vi.fn(),
  referenceCandidates: vi.fn(),
  resolveReferences: vi.fn(),
  createFile: vi.fn(),
  deleteFile: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
const upload = vi.hoisted(() => ({ putFile: vi.fn(), UploadHttpError: class extends Error {} }))
vi.mock('../files/upload', () => upload)

import { CommentComposer, CommentList } from '../work/CommentsTab'
import { DocComments } from '../docs/DocComments'
import { renderWithProviders } from '../../test/renderWithProviders'


const complex = [
  '### Plan',
  'First **bold** and [linked](https://example.com/spec) with `code`',
  '3. three\n   - nested\n4. four',
  '> quoted',
  '```rust\nfn main() {}\n```',
].join('\n\n') + '  \n'

const ticketComment = (id: string, bodyMd: string): TicketComment => ({
  id, version: 5, ticketId: 't1', authorId: 'u1', authorName: 'Alice', bodyMd, createdAt: '2026-10-29T00:00:00Z', editedAt: null, attachments: [], canEdit: true, canDelete: true,
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u1', displayName: 'Alice', email: 'a@example.com' })
  api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
  api.searchDirectory.mockResolvedValue({ results: [] })
  api.referenceCandidates.mockResolvedValue({ tickets: [], docs: [] })
  api.resolveReferences.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

function ticket() {
  return renderWithProviders(<><CommentList ticketId="t1" workspaceId="w1" /><CommentComposer ticketId="t1" workspaceId="w1" /></>)
}
/** A Doc comment's Edit and Delete are in its "more" menu. */
async function pickFromCommentMenu(item: string) {
  fireEvent.click(await screen.findByRole('button', { name: /More actions for/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: item }))
}
async function editBox() {
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  return screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Edit' })
}

describe('a file dropped into the text of a comment that does not upload', () => {
  it('is named as what stops sending', async () => {
    api.getTicketComments.mockResolvedValue([])
    api.createFile.mockRejectedValue(new Error('offline'))
    ticket()
    const box = await screen.findByRole('textbox', { name: /Write a comment|comment/i })
    fireEvent.change(box, { target: { value: 'see this' } })
    fireEvent.drop(box, { dataTransfer: { files: [new File(['x'], 'a.txt')], types: ['Files'] } })
    expect(await screen.findByText(/Retry or remove the files that failed to upload before sending/)).toBeTruthy()
  })
})

describe('editing a ticket comment keeps the Markdown it holds (FEA-193)', () => {
  it('renders the saved source and previews edits with the same formatting', async () => {
    api.getTicketComments.mockResolvedValue([ticketComment('c1', complex)])
    api.editTicketComment.mockResolvedValue({})
    ticket()
    expect((await screen.findByRole('heading', { name: 'Plan' })).tagName).toBe('H3')
    const box = await editBox()
    expect(box.value).toBe(complex)
    const changed = complex.replace('four', 'five')
    fireEvent.change(box, { target: { value: changed } })
    const section = within(box.closest('.comment-edit') as HTMLElement)
    fireEvent.click(section.getByRole('button', { name: 'Format' })); fireEvent.click(section.getByRole('tab', { name: 'Preview' }))
    expect(await section.findByRole('heading', { name: 'Plan' })).toBeTruthy()
    expect(section.getAllByRole('list')[0].getAttribute('start')).toBe('3')
    fireEvent.click(section.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editTicketComment).toHaveBeenCalledWith('t1', 'c1', changed, 5, []))
  })

  it('skips unchanged saves and returns focus on Escape or Cancel', async () => {
    api.getTicketComments.mockResolvedValue([ticketComment('c1', complex)])
    ticket()
    await editBox()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull())
    fireEvent.keyDown(await editBox(), { key: 'Escape', keyCode: 27 })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit' })))
    fireEvent.change(await editBox(), { target: { value: 'changed and then abandoned' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    expect(api.editTicketComment).not.toHaveBeenCalled()
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeTruthy()
  })

  it('submits with Ctrl+Enter and preserves input when refused', async () => {
    api.getTicketComments.mockResolvedValue([ticketComment('c1', 'one')])
    api.editTicketComment.mockRejectedValueOnce(new Error('503')).mockResolvedValue({})
    ticket()
    const box = await editBox()
    fireEvent.change(box, { target: { value: 'one\n**two**  ' } })
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 13 })
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229, ctrlKey: true, isComposing: true })
    fireEvent.keyDown(box, { key: 'Escape', keyCode: 229, isComposing: true })
    expect(api.editTicketComment).not.toHaveBeenCalled()
    expect(box.isConnected).toBe(true)
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 13, ctrlKey: true })
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(box.value).toBe('one\n**two**  ')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editTicketComment).toHaveBeenCalledTimes(2))
    expect(api.editTicketComment.mock.calls[1]![2]).toBe('one\n**two**  ')
  })

  it('keeps a single line break visible and refuses an empty edit', async () => {
    api.getTicketComments.mockResolvedValue([ticketComment('c1', 'first\nsecond')])
    ticket()
    const shown = await screen.findByText(/first/)
    expect(shown.querySelector('br')).toBeTruthy()
    fireEvent.change(await editBox(), { target: { value: '  ' } })
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('Escape in the comment editor (FEA-193, FEA-198)', () => {
  it('reaches the panel around it, so a Ticket panel closes on Escape with the keyboard in the comment box', async () => {
    api.getTicketComments.mockResolvedValue([])
    const closed = vi.fn()
    renderWithProviders(
      <div onKeyDown={(event) => { if (event.key === 'Escape' && !event.defaultPrevented) closed() }}>
        <CommentComposer ticketId="t1" workspaceId="w1" />
      </div>,
    )
    const box = await screen.findByRole('textbox', { name: 'Write a comment' })
    fireEvent.keyDown(box, { key: 'Escape', keyCode: 27 })
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('belongs to the list of people while it is open, and to the page again when it is shut', async () => {
    api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
    api.searchDirectory.mockResolvedValue({ results: [{ type: 'person', id: 'u3', title: 'Cara', subtitle: '', person: { id: 'u3', displayName: 'Cara Doe', username: null, email: '', organizationId: 'o', organizationName: 'Acme', affiliation: [] } }] })
    const closed = vi.fn()
    renderWithProviders(
      <div onKeyDown={(event) => { if (event.key === 'Escape' && !event.defaultPrevented) closed() }}>
        <DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />
      </div>,
    )
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /Write a comment/ })
    fireEvent.input(box, { target: { value: '@Ca' } })
    box.setSelectionRange(3, 3)
    await screen.findByRole('option', { name: /Cara Doe/ })
    fireEvent.keyDown(box, { key: 'Escape', keyCode: 27 })
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(closed).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Escape', keyCode: 27 })
    expect(closed).toHaveBeenCalledTimes(1)
  })
})

describe('writing a ticket comment (FEA-193)', () => {
  it('previews Markdown, keeps the draft on failure and retries with the same idempotency key', async () => {
    api.getTicketComments.mockResolvedValue([])
    api.createTicketComment.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({})
    ticket()
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Write a comment' })
    const source = 'Plain **strong**  \n- item\n'
    fireEvent.change(box, { target: { value: source } })
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 13 })
    expect(api.createTicketComment).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Format' })); fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect((await screen.findByText('strong')).tagName).toBe('STRONG')
    fireEvent.click(screen.getByRole('tab', { name: 'Write' }))
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 13, ctrlKey: true })
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(box.value).toBe(source)
    expect(api.createTicketComment).toHaveBeenCalledWith('t1', source, [], expect.any(String))
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    await waitFor(() => expect(box.value).toBe(''))
    expect(api.createTicketComment.mock.calls[1]).toEqual(api.createTicketComment.mock.calls[0])
  })

  it('refuses empty or whitespace-only comments', async () => {
    api.getTicketComments.mockResolvedValue([])
    ticket()
    const box = await screen.findByRole('textbox', { name: 'Write a comment' })
    expect((screen.getByRole('button', { name: 'Comment' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 13, ctrlKey: true })
    fireEvent.change(box, { target: { value: '   ' } })
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 13, ctrlKey: true })
    expect(api.createTicketComment).not.toHaveBeenCalled()
  })
})

describe('editing a Doc comment keeps its Markdown references', () => {
  const bob = '10000000-0000-4000-8000-000000000002'
  const cara = '10000000-0000-4000-8000-000000000003'
  const bodyMd = `[@](penfii:user/${bob}) please look at **this** and write @nobody`
  const docComment = { id: 'c1', version: 2, authorId: 'u1', authorName: 'Alice', createdAt: '2026-10-20T00:00:00Z', editedAt: null, bodyMd, attachments: [] }

  function docs() {
    return renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />)
  }

  it('saves a changed line with the same mention and the typed @name as plain text', async () => {
    api.getDocComments.mockResolvedValue({ items: [docComment], nextCursor: null })
    api.editDocComment.mockResolvedValue({})
    docs()
    await pickFromCommentMenu('Edit')
    const box = screen.getByRole('textbox', { name: 'Edit' })
    fireEvent.change(box, { target: { value: `${bodyMd}!` } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editDocComment).toHaveBeenCalledWith('d', 'c1', `${bodyMd}!`, 2, []))
  })

  it('adds a mention picked while editing next to the one that was there', async () => {
    api.getDocComments.mockResolvedValue({ items: [docComment], nextCursor: null })
    api.searchDirectory.mockResolvedValue({ results: [{ type: 'person', id: cara, title: 'Cara', person: { id: cara, displayName: 'Cara Doe' } }] })
    api.editDocComment.mockResolvedValue({})
    docs()
    await pickFromCommentMenu('Edit')
    const box = screen.getByRole('textbox', { name: 'Edit' })
    const next = `${bodyMd} @Ca`
    fireEvent.input(box, { target: { value: next } })
    ;(box as HTMLTextAreaElement).setSelectionRange(next.length, next.length)
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Cara Doe/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editDocComment).toHaveBeenCalledWith('d', 'c1', `${bodyMd} [@](penfii:user/${cara}) `, 2, []))
  })

  it('adds a file while editing, as a Ticket comment edit does, and asks before closing with an unsaved one (area 4 item 2)', async () => {
    const withFile = { ...docComment, attachments: [{ id: 'a1', fileId: 'f-old', filename: 'old.pdf', byteSize: 3, mime: 'application/pdf', state: 'AVAILABLE' }] }
    api.getDocComments.mockResolvedValue({ items: [withFile], nextCursor: null })
    api.createFile.mockResolvedValue({ id: 'f-new' })
    upload.putFile.mockReturnValue({ done: Promise.resolve({ mime: 'text/plain', state: 'AVAILABLE' }), abort: vi.fn() })
    api.editDocComment.mockResolvedValue({})
    api.deleteFile.mockResolvedValue(undefined)
    docs()
    await pickFromCommentMenu('Edit')
    const edit = screen.getByRole('textbox', { name: 'Edit' }).closest('.comment-surface') as HTMLElement
    const input = edit.querySelector<HTMLInputElement>('input[type=file]')!
    fireEvent.change(input, { target: { files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] } })
    expect(await within(edit).findByText(/notes\.txt/)).toBeTruthy()

    // Cancel with an unsaved file asks; keeping goes on editing.
    fireEvent.click(within(edit).getByRole('button', { name: 'Cancel edit' }))
    const ask = await screen.findByRole('dialog', { name: 'Discard the added files?' })
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByRole('textbox', { name: 'Edit' })).toBeTruthy()

    // An unchanged text with an added file is an edit: the file is sent, the old one is not named again.
    await waitFor(() => expect((within(edit).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(within(edit).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editDocComment).toHaveBeenCalledWith('d', 'c1', bodyMd, 2, ['f-new']))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull())
    // Saved files are the comment's now: closing removed nothing.
    expect(api.deleteFile).not.toHaveBeenCalled()
  })

  it('sends nothing when an unchanged comment is saved', async () => {
    api.getDocComments.mockResolvedValue({ items: [docComment], nextCursor: null })
    docs()
    await pickFromCommentMenu('Edit')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull())
    expect(api.editDocComment).not.toHaveBeenCalled()
  })

  it('posts a new Markdown comment and keeps the source when posting fails', async () => {
    api.createDocComment.mockRejectedValueOnce(new Error('503')).mockResolvedValue({})
    docs()
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /Write a comment/ })
    const source = '**first try**'
    fireEvent.change(box, { target: { value: source } })
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 13, ctrlKey: true })
    expect((await screen.findByRole('alert')).textContent).toMatch(/we do not know whether it was done/)
    expect(box.value).toBe(source)
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    await waitFor(() => expect(api.createDocComment).toHaveBeenCalledTimes(2))
    // The same key, so that a comment that was posted after all is not posted twice.
    expect(typeof api.createDocComment.mock.calls[0]![3]).toBe('string')
    expect(api.createDocComment.mock.calls[1]![3]).toBe(api.createDocComment.mock.calls[0]![3])
    expect(api.createDocComment.mock.calls[1]![1]).toBe(source)
  })
})

// C-5 (M63, no silent loss): the unsaved text of an edit box outlives a reload, is offered, and saves against the version it started from.
describe('an unsaved comment edit outlives a reload (C-5)', () => {
  const OFFER = 'You have an edit that was not saved'

  it('Ticket comment: offered, continued with its text, saved against the started version; Cancel and Discard leave nothing', async () => {
    api.getTicketComments.mockResolvedValue([ticketComment('c1', 'one')])
    const first = ticket()
    fireEvent.change(await editBox(), { target: { value: 'one, half edited' } })
    first.unmount() // a reload: the tab's storage stays
    api.getTicketComments.mockResolvedValue([{ ...ticketComment('c1', 'one, changed by someone else'), version: 6 }])
    api.editTicketComment.mockResolvedValue({})
    ticket()
    expect(await screen.findByText(OFFER)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue editing' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Edit' })
    expect(box.value).toBe('one, half edited')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editTicketComment).toHaveBeenCalledWith('t1', 'c1', 'one, half edited', 5, []))
  })

  it('Ticket comment: Cancel edit and Discard remove the kept text', async () => {
    api.getTicketComments.mockResolvedValue([ticketComment('c1', 'one')])
    const first = ticket()
    fireEvent.change(await editBox(), { target: { value: 'abandoned' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull())
    first.unmount()
    const second = ticket()
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeTruthy()
    expect(screen.queryByText(OFFER)).toBeNull()
    fireEvent.change(await editBox(), { target: { value: 'again' } })
    second.unmount()
    ticket()
    fireEvent.click(await screen.findByRole('button', { name: 'Discard the unsaved edit' }))
    // Asked first (PFI-255).
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.queryByText(OFFER)).toBeNull())
  })

  it('Doc comment: offered, continued with its text, saved against the started version', async () => {
    const comment = { id: 'c1', version: 2, authorId: 'u1', authorName: 'Alice', createdAt: '2026-10-20T00:00:00Z', editedAt: null, bodyMd: 'plain', attachments: [] }
    api.getDocComments.mockResolvedValue({ items: [comment], nextCursor: null })
    const docs = () => renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />)
    const first = docs()
    await pickFromCommentMenu('Edit')
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit' }), { target: { value: 'plain, half edited' } })
    first.unmount()
    api.getDocComments.mockResolvedValue({ items: [{ ...comment, version: 3, bodyMd: 'plain, changed' }], nextCursor: null })
    api.editDocComment.mockResolvedValue({})
    docs()
    expect(await screen.findByText(OFFER)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Continue editing' }))
    expect((screen.getByRole('textbox', { name: 'Edit' }) as HTMLTextAreaElement).value).toBe('plain, half edited')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editDocComment).toHaveBeenCalledWith('d', 'c1', 'plain, half edited', 2, []))
  })

  const keptTexts = () => Object.keys(localStorage).filter((key) => key.startsWith('penfii.keptEdit'))
  const plainComment = { id: 'c1', version: 2, authorId: 'u1', authorName: 'Alice', createdAt: '2026-10-20T00:00:00Z', editedAt: null, bodyMd: 'plain', attachments: [] }
  const plainDoc = () => {
    api.getDocComments.mockResolvedValue({ items: [plainComment], nextCursor: null })
    return renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />)
  }

  it('Doc comment: Discard on the offer removes the kept text and sends nothing', async () => {
    const first = plainDoc()
    await pickFromCommentMenu('Edit')
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit' }), { target: { value: 'abandoned' } })
    first.unmount()
    const second = plainDoc()
    fireEvent.click(await screen.findByRole('button', { name: 'Discard the unsaved edit' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.queryByText(OFFER)).toBeNull())
    expect(keptTexts()).toEqual([])
    expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull()
    expect(api.editDocComment).not.toHaveBeenCalled()
    second.unmount()
    plainDoc()
    expect(await screen.findByRole('button', { name: /More actions for/ })).toBeTruthy()
    expect(screen.queryByText(OFFER)).toBeNull()
  })

  it('Doc comment: the box takes no text while the save is on its way, and nothing is kept after it', async () => {
    let answer: (value: unknown) => void = () => undefined
    api.editDocComment.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    plainDoc()
    await pickFromCommentMenu('Edit')
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit' }), { target: { value: 'plain, saved' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Edit' }) as HTMLTextAreaElement).disabled).toBe(true))
    expect(keptTexts()).toHaveLength(1)
    answer({})
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull())
    expect(keptTexts()).toEqual([])
  })

  it('Doc comment: Cancel edit removes the kept text', async () => {
    const comment = { id: 'c1', version: 2, authorId: 'u1', authorName: 'Alice', createdAt: '2026-10-20T00:00:00Z', editedAt: null, bodyMd: 'plain', attachments: [] }
    api.getDocComments.mockResolvedValue({ items: [comment], nextCursor: null })
    const docs = () => renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />)
    const first = docs()
    await pickFromCommentMenu('Edit')
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit' }), { target: { value: 'abandoned' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit' })).toBeNull())
    first.unmount()
    docs()
    expect(await screen.findByRole('button', { name: /More actions for/ })).toBeTruthy()
    expect(screen.queryByText(OFFER)).toBeNull()
  })
})
