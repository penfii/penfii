import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  me: vi.fn(),
  getTicketComments: vi.fn(),
  createTicketComment: vi.fn(),
  getDocComments: vi.fn(),
  createDocComment: vi.fn(),
  searchDirectory: vi.fn(),
  referenceCandidates: vi.fn(),
  resolveReferences: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { CommentComposer } from '../work/CommentsTab'
import { DocComments } from '../docs/DocComments'
import { renderWithProviders } from '../../test/renderWithProviders'

const ticketKey = 'penfii.commentDraft.v2:u1:ticket:t1'
const docKey = 'penfii.commentDraft.v2:u1:doc:d1'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  sessionStorage.setItem('penfii.tab.id', 'me')
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u1', displayName: 'Alice', email: 'a@example.com' })
  api.getTicketComments.mockResolvedValue([])
  api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
  api.searchDirectory.mockResolvedValue({ results: [] })
  api.referenceCandidates.mockResolvedValue({ tickets: [], docs: [] })
  api.resolveReferences.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const ticketBox = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Write a comment' })
const docBox = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: /Write a comment \(type @/ })

describe('a comment being written survives a reload and the end of the session (SI-12, M52)', () => {
  it('ticket: the text comes back after the page is opened again, and posting it clears it', async () => {
    renderWithProviders(<CommentComposer ticketId="t1" workspaceId="w1" />)
    fireEvent.change(await ticketBox(), { target: { value: '세션 만료 직전 댓글' } })
    await waitFor(() => expect(localStorage.getItem(`${ticketKey}:me`)).toContain('세션 만료 직전 댓글'))
    cleanup()

    api.createTicketComment.mockResolvedValue({})
    renderWithProviders(<CommentComposer ticketId="t1" workspaceId="w1" />)
    await waitFor(async () => expect((await ticketBox()).value).toBe('세션 만료 직전 댓글'))
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    await waitFor(() => expect(api.createTicketComment).toHaveBeenCalled())
    await waitFor(() => expect(localStorage.getItem(`${ticketKey}:me`)).toBeNull())
  })

  it('ticket: emptying the box removes the kept text', async () => {
    renderWithProviders(<CommentComposer ticketId="t1" workspaceId="w1" />)
    const box = await ticketBox()
    fireEvent.change(box, { target: { value: 'x' } })
    await waitFor(() => expect(localStorage.getItem(`${ticketKey}:me`)).not.toBeNull())
    fireEvent.change(box, { target: { value: '' } })
    await waitFor(() => expect(localStorage.getItem(`${ticketKey}:me`)).toBeNull())
  })

  it('ticket: a comment left in a tab that was closed is offered in the next one', async () => {
    localStorage.setItem(`${ticketKey}:closed`, JSON.stringify({ v: 2, markdown: '닫힌 탭의 댓글', savedAt: new Date().toISOString() }))
    renderWithProviders(<CommentComposer ticketId="t1" workspaceId="w1" />)
    await waitFor(async () => expect((await ticketBox()).value).toBe('닫힌 탭의 댓글'))
    expect(localStorage.getItem(`${ticketKey}:closed`)).toBeNull()
  })

  it('doc: the text comes back after the page is opened again, and posting it clears it', async () => {
    renderWithProviders(<DocComments workspaceId="w1" docId="d1" userId="u1" canManage={false} refreshTick={0} />)
    fireEvent.change(await docBox(), { target: { value: '문서 댓글 초안' } })
    await waitFor(() => expect(localStorage.getItem(`${docKey}:me`)).toContain('문서 댓글 초안'))
    cleanup()

    api.createDocComment.mockResolvedValue({})
    renderWithProviders(<DocComments workspaceId="w1" docId="d1" userId="u1" canManage={false} refreshTick={0} />)
    await waitFor(async () => expect((await docBox()).value).toBe('문서 댓글 초안'))
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    await waitFor(() => expect(api.createDocComment).toHaveBeenCalled())
    await waitFor(() => expect(localStorage.getItem(`${docKey}:me`)).toBeNull())
  })

  it('drops a kept comment older than 14 days', async () => {
    localStorage.setItem(`${ticketKey}:me`, JSON.stringify({ v: 2, markdown: 'stale', savedAt: new Date(Date.now() - 15 * 86_400_000).toISOString() }))
    renderWithProviders(<CommentComposer ticketId="t1" workspaceId="w1" />)
    expect((await ticketBox()).value).toBe('')
    await waitFor(() => expect(localStorage.getItem(`${ticketKey}:me`)).toBeNull())
  })
})
