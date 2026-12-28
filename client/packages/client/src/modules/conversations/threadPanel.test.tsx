import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@penfii/contracts'
import { ApiError } from '@penfii/api-client'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { DESKTOP, PHONE, setViewport } from '../../test/viewport'

const api = vi.hoisted(() => ({
  getConversation: vi.fn(), listThread: vi.fn(), getThreadRead: vi.fn(), getSpace: vi.fn(), locateMessage: vi.fn(), markThreadRead: vi.fn(),
  getSubscription: vi.fn(), me: vi.fn(), serverInfo: vi.fn(), listPeople: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { ConversationLiveProvider } from './live'
import { ThreadPanel } from './ThreadPanel'
import { FacesProvider } from '../people/faces'

class QuietSocket {
  static last: QuietSocket | null = null
  constructor() { QuietSocket.last = this }
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  send() {}
  close() {}
}
class QuietObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
}

function message(id: string, seq: number, text: string, patch: Partial<Message> = {}): Message {
  return {
    id, conversationId: 'c1', streamSeq: seq, authorId: 'u2', authorDisplayName: 'Minkyu', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 1,
    bodyMd: text, deleted: false, createdAt: '2026-11-05T01:14:00Z', editedAt: null, replyCount: 0, reactions: [], attachments: [], ...patch,
  } as Message
}

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>
}

function mount(props: { readOnly?: boolean; originInView?: boolean; onShowOrigin?: () => void; place?: string | null } = {}) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/w/w1/c/c1/t/r1']}>
        <I18nProvider>
          <Where />
          <Routes>
            <Route path="/w/:workspaceId/c/:conversationId/t/:rootId" element={
              <FacesProvider workspaceId="w1">
              <ConversationLiveProvider conversationId="c1">
                <ThreadPanel
                  workspaceId="w1"
                  conversationId="c1"
                  rootId="r1"
                  currentUserId="u1"
                  names={{}}
                  attempt={null}
                  onRetry={() => undefined}
                  onNotFound={() => undefined}
                  commentOnId={null}
                  onComment={() => undefined}
                  onClearComment={() => undefined}
                  place={props.place ?? '#release'}
                  readOnly={props.readOnly}
                  originInView={props.originInView}
                  onShowOrigin={props.onShowOrigin}
                />
              </ConversationLiveProvider>
              </FacesProvider>
            } />
            <Route path="/w/:workspaceId/c/:conversationId" element={<p>conversation</p>} />
          </Routes>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  api.listPeople.mockResolvedValue([])
  setViewport(DESKTOP)
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('WebSocket', QuietSocket)
  vi.stubGlobal('IntersectionObserver', QuietObserver)
  api.getConversation.mockResolvedValue({ id: 'c1', generation: 1, readThroughSeq: 0, manualUnreadFromSeq: null, title: null, kind: 'CHANNEL', lastChangeSeq: 1 })
  api.getThreadRead.mockResolvedValue({ generation: 1, readThroughSeq: 0, manualUnreadFromSeq: null })
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getSubscription.mockResolvedValue({ subscribed: false })
  api.markThreadRead.mockResolvedValue({ generation: 1, readThroughSeq: 0, manualUnreadFromSeq: null })
  api.me.mockResolvedValue({ id: 'u1', displayName: 'Me', email: 'me@example.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('a thread with no replies (PFI-160)', () => {
  beforeEach(() => api.listThread.mockResolvedValue({ generation: 1, messages: [message('r1', 5, 'Release checklist is shared')] }))

  it('shows the photo of the first message\'s author', async () => {
    api.listPeople.mockResolvedValue([{ userId: 'u2', displayName: 'Minkyu', state: 'ACTIVE', hasAvatar: true, avatarRevision: 3 }])
    const view = mount()
    await waitFor(() => expect(view.container.querySelector('.comment-origin-row img[src="/v1/users/u2/avatar?v=3"]')).not.toBeNull())
  })

  it('shows the first message as a card, then an empty state that says what to do', async () => {
    mount()
    expect(await screen.findByText('No replies yet')).toBeTruthy()
    const card = document.querySelector('.comment-origin') as HTMLElement
    expect(within(card).getByText('Release checklist is shared')).toBeTruthy()
    expect(within(card).getByText('Minkyu')).toBeTruthy()
    expect(document.querySelector('.thread-empty')?.textContent).toContain('Be the first to reply.')
    expect(document.querySelector('.reply-divider')).toBeNull()
  })

  it('says where the thread is under its title', async () => {
    mount()
    await screen.findByText('No replies yet')
    expect(document.querySelector('.thread-place')?.textContent).toBe('#release')
  })

  it('leaves the title to the bar on a phone, and keeps the place', async () => {
    setViewport(PHONE)
    mount()
    expect(await screen.findByText('#release')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Thread' })).toBeNull()
  })

  it('offers the way to the message in the conversation only when it is not on screen there', async () => {
    const show = vi.fn()
    const view = mount({ originInView: true, onShowOrigin: show })
    await screen.findByText('No replies yet')
    expect(screen.queryByRole('button', { name: 'Show original in the channel' })).toBeNull()
    view.unmount()
    mount({ originInView: false, onShowOrigin: show })
    fireEvent.click(await screen.findByRole('button', { name: 'Show original in the channel' }))
    expect(show).toHaveBeenCalledTimes(1)
  })
})

describe('a thread with replies', () => {
  beforeEach(() =>
    api.listThread.mockResolvedValue({
      generation: 1,
      messages: [
        message('r1', 5, 'Release checklist is shared', { replyCount: 2, reactions: [{ emoji: '👍', count: 2, userIds: ['u1', 'u3'], reactedByMe: true }] }),
        message('a1', 6, 'Looks good', { threadRootId: 'r1' }),
        message('a2', 7, 'Shipping it', { threadRootId: 'r1', authorId: 'u1', authorDisplayName: 'Me' }),
      ],
    }),
  )

  it('separates the first message from the replies with the reply count, and drops the empty state', async () => {
    mount()
    expect(await screen.findByText('Looks good')).toBeTruthy()
    expect(screen.queryByText('No replies yet')).toBeNull()
    expect(within(screen.getByRole('separator')).getByText('Replies: 2')).toBeTruthy()
  })

  it('shows the reactions of the first message in the card, without a way to change them', async () => {
    mount()
    await screen.findByText('Looks good')
    const card = document.querySelector('.comment-origin') as HTMLElement
    expect(card.querySelector('.reaction-chip')?.textContent).toContain('👍')
    expect(card.querySelector('button.reaction-chip')).toBeNull()
  })

  it('closes on Escape, back to the conversation', async () => {
    mount()
    await screen.findByText('Looks good')
    fireEvent.keyDown(document.querySelector('.thread-panel') as Element, { key: 'Escape' })
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c1'))
  })

  it('does not close on the Escape that closes a message menu, which uses it first', async () => {
    mount()
    await screen.findByText('Looks good')
    const row = document.querySelector('[data-message-id="a1"]') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: 'Message actions' }))
    const menu = within(row).getByRole('menu', { name: 'Message actions' })
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(within(row).queryByRole('menu')).toBeNull()
    expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c1/t/r1')
  })

  it('closes on Escape when the focus is nowhere, but not while it is in a menu', async () => {
    mount()
    await screen.findByText('Looks good')
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c1'))
  })

  it('has one tab stop among the replies', async () => {
    mount()
    await screen.findByText('Looks good')
    const stops = [...document.querySelectorAll<HTMLElement>('.thread-panel article.message')].filter((row) => row.tabIndex === 0)
    expect(stops).toHaveLength(1)
  })
})

describe('a thread whose first message was deleted', () => {
  it('keeps the thread and its replies, and says the message was deleted', async () => {
    api.listThread.mockResolvedValue({
      generation: 1,
      messages: [message('r1', 5, '', { deleted: true, replyCount: 1 }), message('a1', 6, 'Still here', { threadRootId: 'r1' })],
    })
    mount()
    expect(await screen.findByText('Still here')).toBeTruthy()
    expect(document.querySelector('.comment-origin [data-message-state="deleted"]')?.textContent).toBe('Deleted message')
    expect(document.querySelector('.comment-origin .comment-origin-row')).toBeNull()
  })
})

describe('a thread of a read-only channel', () => {
  it('keeps the first message and replies readable, and offers nothing that writes on a reply', async () => {
    api.listThread.mockResolvedValue({ generation: 1, messages: [message('r1', 5, 'Archived hello', { replyCount: 1 }), message('a1', 6, 'An answer', { threadRootId: 'r1' })] })
    mount({ readOnly: true })
    expect(await screen.findByText('An answer')).toBeTruthy()
    expect(document.querySelector('.comment-origin')).not.toBeNull()
    const row = document.querySelector('[data-message-id="a1"]') as HTMLElement
    expect(within(row).queryByRole('button', { name: 'Add reaction' })).toBeNull()
  })
})

describe('a thread read that fails (PFI-267)', () => {
  const down = () => new ApiError(502, 'bad_gateway', 'bad gateway')
  const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const settle = async () => { for (let i = 0; i < 5; i += 1) await tick(1) }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(1)
  })
  afterEach(() => { vi.useRealTimers() })

  it('offers a retry for the first read, and applies a reply that could not be read once reads answer', async () => {
    const root = message('r1', 1, 'the root')
    let replies = [message('m2', 2, 'first reply', { threadRootId: 'r1' })]
    let failing = true
    api.listThread.mockImplementation(async () => {
      if (failing) throw down()
      return { generation: 1, messages: [root, ...replies] }
    })
    mount()
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('Could not load the conversation.')
    failing = false
    act(() => { screen.getByRole('button', { name: 'Try again' }).click() })
    await settle()
    expect(screen.getByText('first reply')).toBeTruthy()

    failing = true
    replies = [...replies, message('m3', 3, 'second reply', { threadRootId: 'r1' })]
    act(() => { QuietSocket.last?.onmessage?.({ data: JSON.stringify({ v: 1, type: 'conversation.change', conversationId: 'c1', changeSeq: 2, messageId: 'm3', messageVersion: 1, changeKind: 'created' }) }) })
    await settle()
    expect(screen.queryByText('second reply')).toBeNull()
    failing = false
    await tick(1_000)
    await settle()
    expect(screen.getByText('second reply')).toBeTruthy()
  })
})
