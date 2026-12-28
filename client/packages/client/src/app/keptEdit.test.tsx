import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import type { Message } from '@penfii/contracts'
import { fakeLocks } from '../test/fakeLocks'
import { renderWithProviders } from '../test/renderWithProviders'

const api = vi.hoisted(() => ({
  me: vi.fn(), serverInfo: vi.fn(), listPeople: vi.fn(), referenceCandidates: vi.fn(), getDocTemplates: vi.fn(),
  getDocComments: vi.fn(), editDocComment: vi.fn(), getTicketComments: vi.fn(), editTicketComment: vi.fn(), editMessage: vi.fn(),
}))
vi.mock('../api', () => ({ api }))

import { MessageRow } from '../modules/conversations/MessageRow'
import { DocComments } from '../modules/docs/DocComments'
import { CommentList } from '../modules/work/CommentsTab'
import { DescriptionSection } from '../modules/work/TicketPanel'
import { fixtureTicket } from '../modules/work/testFixtures'
import type { TicketConflict } from '../modules/work/useTicketEditor'
import { queryKeys } from '../data/queryKeys'
import { claimTab } from './tabDrafts'
import { keptDrafts } from './keptDrafts'
import { findKeptEdit, focusKeptEdit, hasKeptEdit, settleKeptEdit } from './keptEdit'
import { discardOffered, takeDraft } from './tabDrafts'

/** jsdom has no Web Locks; the rest of its navigator stays. */
const setLocks = (value: unknown) => Object.defineProperty(navigator, 'locks', { value, configurable: true })
const at = '2026-12-01T00:00:00Z'
const save = vi.fn()
let locks = fakeLocks()

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  locks = fakeLocks()
  // jsdom lays nothing out: the message menu brings itself into view.
  Element.prototype.scrollIntoView = vi.fn()
  setLocks(locks)
  sessionStorage.setItem('penfii.tab.id', 'me')
  await claimTab()
  api.me.mockResolvedValue({ id: 'u1', displayName: 'Al', email: 'a@x.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
  api.listPeople.mockResolvedValue([])
  api.getDocTemplates.mockResolvedValue([])
  const comment = { id: 'c1', authorId: 'u1', authorName: 'Al', bodyMd: 'saved text', createdAt: at, updatedAt: at, version: 5, attachments: [], canEdit: true, canDelete: true }
  api.getDocComments.mockResolvedValue({ items: [comment], nextCursor: null })
  api.getTicketComments.mockResolvedValue([comment])
  api.editDocComment.mockResolvedValue({})
  api.editTicketComment.mockResolvedValue({})
  api.editMessage.mockResolvedValue({})
  save.mockResolvedValue(true)
})
afterEach(() => {
  cleanup()
  Reflect.deleteProperty(navigator, 'locks')
  vi.resetAllMocks()
})

/** What a tab left behind: an edit of `text`, started from version 3. */
function leave(kind: string, id: string, tab: string, text = 'left behind', savedAt = new Date().toISOString()) {
  const key = `penfii.keptEdit.v1:u1:${kind}:${id}:${tab}`
  localStorage.setItem(key, JSON.stringify({ v: 1, text, initial: 'what it started from', version: 3, savedAt }))
  return key
}
const base = 'penfii.keptEdit.v1:u1:message:m1'

const message = (patch: Partial<Message> = {}): Message => ({
  id: 'm1', conversationId: 'c1', streamSeq: 2, authorId: 'u1', authorDisplayName: 'Al', authorKind: 'HUMAN', threadRootId: null, replyToId: null,
  version: 5, bodyMd: 'saved text', deleted: false, createdAt: at, editedAt: null, replyCount: 0, reactions: [], attachments: [], ...patch,
} as Message)
const nothing = () => undefined
const row = (id: string, readOnly = false) => (
  <MessageRow key={id} message={message({ id })} currentUserId="u1" names={{}} scrollRoot={null} readOnly={readOnly} onVisible={nothing} onMessage={nothing} onNotFound={nothing} onManualUnread={nothing} />
)
const description = (canEdit: boolean) => (
  <DescriptionSection ticket={fixtureTicket({ id: 't1', revisionNo: 5, descriptionMd: 'saved text' })} canEdit={canEdit} busy={false} save={save} conflict={null} clearConflict={nothing} />
)

const kinds = [
  { kind: 'message', id: 'm1', show: (readOnly = false) => row('m1', readOnly), sent: () => api.editMessage, version: (call: unknown[]) => (call[1] as { expectedVersion: number }).expectedVersion },
  { kind: 'doc-comment', id: 'c1', show: (readOnly = false) => <DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} projectArchived={readOnly} />, sent: () => api.editDocComment, version: (call: unknown[]) => call[3] },
  { kind: 'ticket-comment', id: 'c1', show: (readOnly = false) => <CommentList ticketId="t" workspaceId="w" projectArchived={readOnly} />, sent: () => api.editTicketComment, version: (call: unknown[]) => call[3] },
  { kind: 'ticket-description', id: 't1', show: (readOnly = false) => description(!readOnly), sent: () => save, version: (call: unknown[]) => call[1] },
]
const box = () => screen.queryAllByRole('textbox').find((element) => (element as HTMLTextAreaElement).value === 'left behind') as HTMLTextAreaElement | undefined

describe.each(kinds)('an edit of a $kind left by a closed tab (PFI-255)', ({ kind, id, show, sent, version }) => {
  it('is offered, is continued in this tab, and reaches the server only on save, against the version it started from', async () => {
    const key = leave(kind, id, 'gone')
    renderWithProviders(show(), { route: '/x' })
    fireEvent.click(await screen.findByRole('button', { name: '이어서 수정' }))
    await waitFor(() => expect(box()).toBeDefined())
    expect(sent()).not.toHaveBeenCalled()
    expect(localStorage.getItem(key)).toBeNull()
    fireEvent.keyDown(box()!, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(sent()).toHaveBeenCalledTimes(1))
    expect(version(sent().mock.calls[0]!)).toBe(3)
    await waitFor(() => expect(Object.keys(localStorage).filter((name) => name.includes('keptEdit'))).toEqual([]))
  })

  it('is not offered while its tab is open', async () => {
    locks.open('penfii.tab:alive')
    leave(kind, id, 'alive')
    const asked = vi.spyOn(locks, 'query')
    renderWithProviders(show(), { route: '/x' })
    await screen.findByText('saved text')
    await waitFor(() => expect(asked).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: '이어서 수정' })).toBeNull()
  })
})

describe('the offer where the thing cannot be edited (PFI-255)', () => {
  it.each(kinds)('shows only what the person wrote of a $kind, to copy', async ({ kind, id, show }) => {
    const written = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: written }, configurable: true })
    const key = leave(kind, id, 'gone')
    renderWithProviders(show(true), { route: '/x' })
    const offer = await screen.findByRole('group', { name: '저장하지 않은 수정이 있습니다' })
    expect(within(offer).getByRole('textbox')).toHaveProperty('value', 'left behind')
    expect(document.body.textContent).not.toContain('what it started from')
    expect(within(offer).queryByRole('button', { name: '이어서 수정' })).toBeNull()
    fireEvent.click(within(offer).getByRole('button', { name: '복사' }))
    await within(offer).findByText('복사했습니다')
    expect(written).toHaveBeenCalledWith('left behind')
    // Not taken over.
    expect(localStorage.getItem(key)).not.toBeNull()
  })
})

describe('discarding, taking and expiry (PFI-255)', () => {
  it('asks first, removes only what was offered, and offers the next one', async () => {
    const older = leave('message', 'm1', 'older', 'older text', new Date(Date.now() - 60_000).toISOString())
    const newer = leave('message', 'm1', 'newer', 'newer text')
    renderWithProviders(row('m1', true), { route: '/x' })
    await screen.findByDisplayValue('newer text')
    fireEvent.click(screen.getByRole('button', { name: '저장하지 않은 수정 버리기' }))
    expect(localStorage.getItem(newer)).not.toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: '버리기' }))
    await screen.findByDisplayValue('older text')
    expect(localStorage.getItem(newer)).toBeNull()
    expect(localStorage.getItem(older)).not.toBeNull()
    // A value that changed since it was offered stays.
    expect(await discardOffered(base, 'older', 'not this')).toBe(false)
  })

  it('removes the original too on save where the browser cannot say which tabs are closed', async () => {
    setLocks(undefined)
    const key = leave('message', 'm1', 'gone')
    const found = await findKeptEdit(base)
    expect(await takeDraft(base, found!.tab)).toBe(true)
    expect(localStorage.getItem(key)).not.toBeNull()
    settleKeptEdit(base)
    expect(localStorage.getItem(key)).toBeNull()
    expect(hasKeptEdit(base)).toBe(false)
  })

  it('neither offers nor counts an edit older than 14 days, and removes it; another person\'s is left alone', async () => {
    const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString()
    const key = leave('message', 'm1', 'gone', 'old', old)
    expect(await findKeptEdit(base)).toBeNull()
    await waitFor(() => expect(localStorage.getItem(key)).toBeNull())
    leave('message', 'm1', 'gone', 'old', old)
    const comment = 'penfii.commentDraft.v2:u1:ticket:t:gone'
    localStorage.setItem(comment, JSON.stringify({ v: 2, markdown: 'old', savedAt: old }))
    expect(keptDrafts().comments).toBe(0)
    expect(Object.keys(localStorage).filter((name) => name.includes('kept') || name === comment)).toEqual([])
    localStorage.setItem('penfii.keptEdit.v1:u2:message:m1:gone', JSON.stringify({ v: 1, text: 'theirs', initial: '', version: 1, savedAt: new Date().toISOString() }))
    expect(await findKeptEdit(base)).toBeNull()
  })

  it('asks the browser nothing where no edit was kept, however many messages of mine are shown', async () => {
    const asked = vi.spyOn(locks, 'query')
    renderWithProviders(<>{row('m1')}{row('m2')}{row('m3')}</>, { route: '/x' })
    await screen.findAllByText('saved text')
    await waitFor(() => expect(api.me).toHaveBeenCalled())
    expect(asked).not.toHaveBeenCalled()
  })

  it('keeps what was written and shows the conflict when the original changed before the save', async () => {
    leave('doc-comment', 'c1', 'gone')
    api.editDocComment.mockRejectedValue(new ApiError(409, 'version_conflict', 'changed'))
    renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />, { route: '/x' })
    fireEvent.click(await screen.findByRole('button', { name: '이어서 수정' }))
    await waitFor(() => expect(box()).toBeDefined())
    fireEvent.keyDown(box()!, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(api.editDocComment).toHaveBeenCalled())
    await screen.findByRole('alert')
    expect(box()).toBeDefined()
  })
})

// The conflict screen loses neither text: what was written stays in the box, and the newer one is there to merge with it.
describe('a kept edit saved over a newer text (PFI-255)', () => {
  const theirs = 'their newer text'
  const newer = { id: 'c1', authorId: 'u1', authorName: 'Al', bodyMd: theirs, createdAt: at, updatedAt: at, version: 6, attachments: [], canEdit: true, canDelete: true }
  const changed = () => new ApiError(409, 'version_conflict', 'changed', { version: 6, bodyMd: theirs })

  function Description() {
    const [conflict, setConflict] = useState<TicketConflict | null>(null)
    const ticket = fixtureTicket({ id: 't1', revisionNo: conflict ? 6 : 5, descriptionMd: conflict ? theirs : 'saved text' })
    return <DescriptionSection ticket={ticket} canEdit busy={false} save={async (patch) => { setConflict({ patch, latest: ticket, again: false }); return false }} conflict={conflict} clearConflict={() => setConflict(null)} />
  }

  it.each([
    ['message', 'm1', () => row('m1'), () => api.editMessage.mockRejectedValue(changed())],
    ['doc-comment', 'c1', () => kinds[1]!.show(), () => api.editDocComment.mockImplementation(() => { api.getDocComments.mockResolvedValue({ items: [newer], nextCursor: null }); return Promise.reject(changed()) })],
    ['ticket-comment', 'c1', () => kinds[2]!.show(), () => api.editTicketComment.mockImplementation(() => { api.getTicketComments.mockResolvedValue([newer]); return Promise.reject(changed()) })],
    ['ticket-description', 't1', () => <Description />, () => undefined],
  ])('keeps both texts of a %s', async (kind, id, show, refuse) => {
    refuse()
    leave(kind, id, 'gone')
    renderWithProviders(show(), { route: '/x' })
    fireEvent.click(await screen.findByRole('button', { name: '이어서 수정' }))
    await waitFor(() => expect(box()).toBeDefined())
    fireEvent.keyDown(box()!, { key: 'Enter', ctrlKey: true })
    // A message shows the newer text beside the box; the others bring it in when what was written is applied over it.
    if (kind === 'message') {
      await screen.findByText(theirs)
      expect(box()).toBeDefined()
      return
    }
    const reapply = await screen.findByRole('button', { name: '최신 위에 다시 적용' })
    expect(box()).toBeDefined()
    fireEvent.click(reapply)
    await waitFor(() => expect(screen.getAllByRole<HTMLTextAreaElement>('textbox').some((field) => field.value.includes('left behind') && field.value.includes(theirs))).toBe(true))
  })
})

/** The Edit control of each kind, as a person reaches it. */
const edits: Record<string, () => Promise<void>> = {
  message: async () => {
    fireEvent.click(screen.getByRole('button', { name: '메시지 작업' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '수정' }))
  },
  'doc-comment': async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Al 님의 댓글 더보기' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '수정' }))
  },
  'ticket-comment': async () => { fireEvent.click(await screen.findByRole('button', { name: '수정' })) },
  'ticket-description': async () => { fireEvent.click(await screen.findByRole('button', { name: '설명 편집' })) },
}

describe.each(kinds)('Edit on a $kind whose other tab closed after it was drawn (PFI-255)', ({ kind, id, show }) => {
  it('shows the offer and gives it the focus', async () => {
    const close = locks.open('penfii.tab:alive')
    leave(kind, id, 'alive')
    const asked = vi.spyOn(locks, 'query')
    renderWithProviders(show(), { route: '/x' })
    await screen.findByText('saved text')
    await waitFor(() => expect(asked).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: '이어서 수정' })).toBeNull()
    close()
    await edits[kind]!()
    const offer = await screen.findByRole('button', { name: '이어서 수정' })
    await waitFor(() => expect(document.activeElement).toBe(offer))
  })
})

describe('Edit where no offer is drawn (PFI-255)', () => {
  it('opens the edit rather than doing nothing', async () => {
    leave('message', 'm1', 'gone')
    const open = vi.fn()
    expect(focusKeptEdit(base, open)).toBe(true)
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
  })
})

describe('a folded Ticket comment with a kept edit (PFI-255)', () => {
  it('is listed, is counted out of the earlier ones, and stays while its box is open', async () => {
    api.getTicketComments.mockResolvedValue(Array.from({ length: 8 }, (_, index) => ({
      id: `c${String(index + 1)}`, authorId: 'u1', authorName: 'Al', bodyMd: `text ${String(index + 1)}`, createdAt: at, updatedAt: at, version: 5, attachments: [], canEdit: true, canDelete: true,
    })))
    leave('ticket-comment', 'c1', 'gone')
    const { client } = renderWithProviders(<CommentList ticketId="t" workspaceId="w" />, { route: '/x' })
    const item = () => document.querySelector('[data-comment-id="c1"]')
    fireEvent.click(await screen.findByRole('button', { name: '이어서 수정' }))
    expect(screen.getByRole('button', { name: '이전 댓글 2개 더 보기' })).toBeTruthy()
    await waitFor(() => expect(box()).toBeDefined())
    // Typed back to where the edit started: nothing is kept, and the open box must not leave the list.
    fireEvent.change(box()!, { target: { value: 'what it started from' } })
    await waitFor(() => expect(Object.keys(localStorage).filter((name) => name.includes('keptEdit'))).toEqual([]))
    // The list is drawn again, as when another comment arrives.
    act(() => { client.setQueryData(queryKeys.ticketComments('t'), (comments: object[]) => [...comments, { ...comments[7], id: 'c9', bodyMd: 'text 9' }]) })
    await screen.findByText('text 9')
    expect(item()?.querySelector('textarea')).toBeTruthy()
    expect(screen.getByRole('button', { name: '이전 댓글 3개 더 보기' })).toBeTruthy()
  })
})
