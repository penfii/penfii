import { createRef, type Ref } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ConversationChange, Message } from '@penfii/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { ApiError } from '@penfii/api-client'
import { ConversationLiveProvider } from './live'
import { Timeline, type TimelineHandle } from './Timeline'
import { NoticeHost } from '../../design/notices'

const api = vi.hoisted(() => ({
  getConversation: vi.fn(),
  listMessages: vi.fn(),
  locateMessage: vi.fn(),
  listChanges: vi.fn(),
  markConversationRead: vi.fn(),
  getSpace: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

class FakeSocket {
  static sockets: FakeSocket[] = []
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.sockets.push(this)
    queueMicrotask(() => this.onopen?.())
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.onclose?.({ code: 1005 })
  }
  /** The server ends it with a close code. */
  end(code: number) {
    this.onclose?.({ code })
  }
  receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

class FakeObserver {
  static all: FakeObserver[] = []
  target: Element | null = null
  constructor(readonly callback: IntersectionObserverCallback) {
    FakeObserver.all.push(this)
  }
  observe(target: Element) {
    this.target = target
  }
  disconnect() {
    FakeObserver.all = FakeObserver.all.filter((observer) => observer !== this)
  }
  /** Delivers one batch of records for the observer of the element `selector` names (several frames' records, oldest first). */
  static batch(selector: string, entries: Array<{ isIntersecting: boolean; boundingClientRect: { bottom: number }; rootBounds: { top: number } }>) {
    const observer = FakeObserver.all.find((item) => item.target?.matches(selector))
    observer?.callback(entries as unknown as IntersectionObserverEntry[], observer as unknown as IntersectionObserver)
  }
  /** Scrolls the top sentinel into view. */
  static reachTop() {
    const observer = FakeObserver.all.find((item) => item.target?.classList.contains('older-sentinel'))
    const entry = { isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry
    observer?.callback([entry], observer as unknown as IntersectionObserver)
  }
}


function message(id: string, streamSeq: number, text: string, patch: Partial<Message> = {}): Message {
  return {
    id,
    streamSeq,
    authorId: 'u1',
    authorDisplayName: 'Ada',
    authorKind: 'HUMAN',
    version: 1,
    deleted: false,
    bodyMd: text,
    createdAt: '2026-11-05T00:00:00Z',
    editedAt: null,
    replyCount: 0,
    replyToId: null,
    threadRootId: null,
    reactions: [],
    attachments: [],
    ...patch,
  }
}

function conversation(id: string, lastChangeSeq: number) {
  return {
    id,
    generation: 1,
    readThroughSeq: 0,
    manualUnreadFromSeq: null,
    title: null,
    kind: 'CHANNEL',
    lastChangeSeq,
  }
}

function change(seq: number, messageId: string, changeKind: string): ConversationChange {
  return { conversationId: 'c1', changeSeq: seq, messageId, messageVersion: 2, changeKind }
}

function frame(changeItem: ConversationChange) {
  return { v: 1, type: 'conversation.change', ...changeItem }
}

function newest(count: number, start: number, text: (seq: number) => string): Message[] {
  return Array.from({ length: count }, (_, index) => {
    const streamSeq = start + index
    return message(`m${String(streamSeq)}`, streamSeq, text(streamSeq))
  })
}

function mount(
  conversationId = 'c1',
  target: { targetMessageId?: string; onLeaveTarget?: () => void; ref?: Ref<TimelineHandle> } = {},
  onNotFound: () => void = () => undefined,
) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/w/ws/c/${conversationId}`]}>
        <I18nProvider>
          <NoticeHost />
          <ConversationLiveProvider conversationId={conversationId}>
            <Timeline
              workspaceId="ws"
              conversationId={conversationId}
              currentUserId="u1"
              names={{}}
              showDmWarning={false}
              attempt={null}
              onRetry={() => undefined}
              onNotFound={onNotFound}
              {...target}
            />
          </ConversationLiveProvider>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return view
}

function sentCursorCount(): number {
  return FakeSocket.sockets.reduce((count, socket) => count + socket.sent.length, 0)
}

async function sentHellos(): Promise<number[]> {
  let cursors: number[] = []
  await waitFor(() => {
    cursors = FakeSocket.sockets.flatMap((socket) => socket.sent.map((payload) => {
      const parsed = JSON.parse(payload) as { afterChangeSeq?: number }
      return parsed.afterChangeSeq
    })).filter((cursor): cursor is number => typeof cursor === 'number')
    expect(cursors.length).toBeGreaterThan(0)
  })
  return cursors
}

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  FakeSocket.sockets = []
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeObserver.all = []
  vi.stubGlobal('IntersectionObserver', FakeObserver)
  api.getConversation.mockReset()
  api.listMessages.mockReset()
  api.locateMessage.mockReset()
  api.listChanges.mockReset()
  api.markConversationRead.mockReset()
  api.getSpace.mockReset()
  api.markConversationRead.mockResolvedValue({ generation: 1, readThroughSeq: 0, manualUnreadFromSeq: null })
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.listChanges.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
})

describe('conversation realtime cursor', () => {
  it('opens the socket at the snapshot cursor, after that snapshot and before history is required to include it', async () => {
    const order: string[] = []
    api.getConversation.mockImplementation(async () => {
      order.push('conversation')
      return conversation('c1', 40)
    })
    api.listMessages.mockImplementation(async () => {
      order.push('history')
      return [message('m1', 1, 'hello')]
    })
    mount()
    expect(await sentHellos()).toEqual([40])
    expect(await screen.findByText('hello')).toBeTruthy()
    expect(order[0]).toBe('conversation')
    expect(order.indexOf('history')).toBeGreaterThan(0)
  })

  it('resets the cursor when the conversation changes', async () => {
    api.getConversation.mockImplementation(async (id: string) => conversation(id, id === 'c1' ? 40 : 3))
    api.listMessages.mockResolvedValue([])
    const view = mount('c1')
    expect(await sentHellos()).toEqual([40])
    view.rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/w/ws/c/c2']}>
          <I18nProvider>
            <ConversationLiveProvider conversationId="c2">
              <Timeline
                workspaceId="ws"
                conversationId="c2"
                currentUserId="u1"
                names={{}}
                showDmWarning={false}
                attempt={null}
                onRetry={() => undefined}
                onNotFound={() => undefined}
              />
            </ConversationLiveProvider>
          </I18nProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(sentCursorCount()).toBeGreaterThan(1))
    const cursors = await sentHellos()
    expect(cursors).toContain(3)
    expect(cursors.filter((cursor) => cursor === 40)).toHaveLength(1)
  })

  it('keeps hasOlder and applies changes that arrive while history is loading', async () => {
    let release: (page: Message[]) => void = () => undefined
    const history = new Promise<Message[]>((resolve) => {
      release = resolve
    })
    const calls: Array<{ beforeSeq?: number; limit: number }> = []
    api.getConversation.mockResolvedValue(conversation('c1', 10))
    api.listMessages.mockImplementation(async (_id: string, query: { beforeSeq?: number; limit: number }) => {
      calls.push(query)
      if (calls.length === 1) return history
      return [message('fresh', 101, 'arrived-later')]
    })
    mount()
    expect(await sentHellos()).toEqual([10])
    const socket = FakeSocket.sockets[0]
    socket?.receive(frame(change(11, 'fresh', 'message.created')))
    socket?.receive(frame(change(12, 'other', 'message.created')))
    release(newest(50, 1, (seq) => `base-${String(seq)}`))
    expect(await screen.findByText('arrived-later')).toBeTruthy()
    await waitFor(() => expect(document.querySelector('.older-sentinel')).toBeTruthy())
    expect(calls[0]?.limit).toBe(50)
    expect(calls[0]?.beforeSeq).toBeUndefined()
  })

  it('a conversation the person lost ends as "cannot open", without a failed request or another attempt', async () => {
    api.getConversation.mockResolvedValue(conversation('c1', 40))
    api.listMessages.mockResolvedValue([message('m1', 1, 'hello')])
    const onNotFound = vi.fn()
    mount('c1', {}, onNotFound)
    expect(await sentHellos()).toEqual([40])
    await screen.findByText('hello')
    const open = FakeSocket.sockets.find((socket) => socket.sent.length > 0)
    open?.end(4404)
    await waitFor(() => expect(onNotFound).toHaveBeenCalled())
    // The snapshot was read once and no socket opened again (liveSocket.test checks that none ever does).
    expect(api.getConversation).toHaveBeenCalledTimes(1)
    expect(FakeSocket.sockets).toHaveLength(1)
  })

  it('says where the first unread message is from the latest record of a batch the page delivered late', async () => {
    api.getConversation.mockResolvedValue(conversation('c1', 40))
    api.listMessages.mockResolvedValue([message('m1', 1, 'hello', { authorId: 'u2', authorDisplayName: 'Bo' })])
    mount('c1')
    await screen.findByText('hello')
    await waitFor(() => expect(document.querySelector('.unread-line')).not.toBeNull())
    const above = { isIntersecting: false, boundingClientRect: { bottom: 10 }, rootBounds: { top: 50 } }
    const inView = { isIntersecting: true, boundingClientRect: { bottom: 80 }, rootBounds: { top: 50 } }
    // The line was in view when the page last looked, and was above the list when the first record was made: not above now.
    act(() => FakeObserver.batch('.unread-line', [above, inView]))
    expect(screen.queryByRole('button', { name: /first unread/i })).toBeNull()
    // And the other way round: in view first, above at the end.
    act(() => FakeObserver.batch('.unread-line', [inView, above]))
    expect(await screen.findByRole('button', { name: /first unread/i })).toBeTruthy()
  })

  it('reconnects from the cursor the live frames advanced', async () => {
    api.getConversation.mockResolvedValue(conversation('c1', 40))
    api.listMessages.mockResolvedValue([message('m1', 1, 'hello')])
    mount()
    expect(await sentHellos()).toEqual([40])
    await screen.findByText('hello')
    const open = FakeSocket.sockets.find((socket) => socket.sent.length > 0)
    open?.receive(frame(change(80, 'm1', 'message.edited')))
    open?.close()
    await waitFor(() => expect(sentCursorCount()).toBeGreaterThan(1), { timeout: 3000 })
    expect(await sentHellos()).toEqual([40, 80])
  })

  it('updates every already-loaded older message in a burst', async () => {
    const window = newest(50, 51, () => 'recent')
    const older = [
      message('old-a', 1, 'alpha'),
      message('old-b', 2, 'beta'),
      message('old-c', 3, 'gamma'),
    ]
    api.getConversation.mockResolvedValue(conversation('c1', 100))
    api.listMessages.mockImplementation(async (_id: string, query: { beforeSeq?: number; limit: number }) => {
      if (query.beforeSeq == null) return window
      if (query.beforeSeq === 51) return older
      const seq = query.beforeSeq - 1
      const current = older.find((item) => item.streamSeq === seq)
      if (!current) return []
      if (current.id === 'old-b') return [{ ...current, deleted: true, body: null }]
      return [{ ...current, version: 2, bodyMd: `${current.id}-edited` }]
    })
    mount()
    expect(await sentHellos()).toEqual([100])
    await waitFor(() => expect(document.querySelector('.older-sentinel')).toBeTruthy())
    act(() => FakeObserver.reachTop())
    act(() => FakeObserver.reachTop())
    expect(await screen.findByText('alpha')).toBeTruthy()
    expect(api.listMessages.mock.calls.filter(([, query]) => query.beforeSeq === 51)).toHaveLength(1)
    expect(screen.getByText('beta')).toBeTruthy()
    const socket = FakeSocket.sockets[0]
    socket?.receive(frame(change(101, 'old-a', 'message.edited')))
    socket?.receive(frame(change(102, 'old-b', 'message.deleted')))
    socket?.receive(frame(change(103, 'old-c', 'message.edited')))
    expect(await screen.findByText('old-a-edited')).toBeTruthy()
    expect(await screen.findByText('old-c-edited')).toBeTruthy()
    const deleted = document.querySelector('[data-message-id="old-b"]')
    expect(deleted?.querySelector('[data-message-state="deleted"]')).toBeTruthy()
  })

  it('opens an old message in place, keeps live messages out of the gap and goes back to the latest on request', async () => {
    api.getConversation.mockResolvedValue(conversation('c1', 300))
    api.locateMessage.mockResolvedValue({ conversationId: 'c1', messageId: 'm100', threadRootId: null, streamSeq: 100, rootStreamSeq: 100 })
    api.listMessages.mockImplementation(async (_id: string, query: { beforeSeq?: number; afterSeq?: number; limit: number }) => {
      if (query.beforeSeq === 101) return newest(50, 51, (seq) => `old-${String(seq)}`).reverse()
      if (query.afterSeq === 100) return newest(50, 101, (seq) => `later-${String(seq)}`).map((entry) => ({ ...entry, authorId: 'u2' })).reverse()
      return []
    })
    const leave = vi.fn()
    mount('c1', { targetMessageId: 'm100', onLeaveTarget: leave })
    expect(await screen.findByText('old-100')).toBeTruthy()
    const target = document.querySelector('[data-message-id="m100"]')
    // The mark starts when the row is seen in a focused window (PFI-177); aria-current is there from the start.
    expect(target?.getAttribute('aria-current')).toBe('location')
    act(() => {
      for (const observer of FakeObserver.all.filter((item) => item.target === target)) observer.callback([{ isIntersecting: true } as IntersectionObserverEntry], observer as unknown as IntersectionObserver)
    })
    await waitFor(() => expect(target?.classList.contains('message-target')).toBe(true))
    expect(target?.getAttribute('aria-current')).toBe('location')
    // Both directions are paged, and the newest page is never read for this view.
    expect(api.listMessages.mock.calls.some(([, query]) => query.beforeSeq == null && query.afterSeq == null)).toBe(false)
    expect(document.querySelector('.older-sentinel')).toBeTruthy()
    expect(document.querySelector('.newer-sentinel')).toBeTruthy()

    const before = api.listMessages.mock.calls.length
    FakeSocket.sockets.find((socket) => socket.sent.length > 0)?.receive(frame(change(301, 'brand-new', 'message.created')))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(api.listMessages.mock.calls.length).toBe(before)
    expect(document.querySelector('[data-message-id="brand-new"]')).toBeNull()

    act(() => screen.getByRole('button', { name: /Jump to latest/ }).click())
    expect(leave).toHaveBeenCalledTimes(1)
  })

  it('brings a message sent from the unread position into view, two quick ones too, without reading what is between', async () => {
    api.getConversation.mockResolvedValue({ ...conversation('c1', 300), readThroughSeq: 100 })
    let latest: (value: Message[]) => void = () => undefined
    api.listMessages.mockImplementation(async (_id: string, query: { beforeSeq?: number; afterSeq?: number; limit: number }) => {
      if (query.beforeSeq === 101) return newest(50, 51, (seq) => `old-${String(seq)}`).reverse()
      if (query.afterSeq === 100) return newest(50, 101, (seq) => `later-${String(seq)}`).map((entry) => ({ ...entry, authorId: 'u2' })).reverse()
      // The newest page: without a cursor. The first read comes before anything was sent.
      if (api.listMessages.mock.calls.filter(([, q]) => q.beforeSeq == null && q.afterSeq == null).length === 1) return newest(50, 251, (seq) => `new-${String(seq)}`).reverse()
      return new Promise<Message[]>((resolve) => { latest = resolve })
    })
    const handle = createRef<TimelineHandle>()
    mount('c1', { ref: handle })
    expect(await screen.findByText('old-100')).toBeTruthy()
    act(() => handle.current!.upsert(message('mine-1', 301, 'first of mine', { authorId: 'u1' })))
    act(() => handle.current!.upsert(message('mine-2', 302, 'second of mine', { authorId: 'u1' })))
    // The page that comes back was read before the second message was stored.
    await act(async () => latest([...newest(49, 252, (seq) => `new-${String(seq)}`), message('mine-1', 301, 'first of mine', { authorId: 'u1' })].reverse()))
    expect(await screen.findByText('first of mine')).toBeTruthy()
    expect(screen.getByText('second of mine')).toBeTruthy()
    expect(screen.queryByText('old-100')).toBeNull()
    // Nothing between was marked read here: no row was seen.
    expect(api.markConversationRead.mock.calls.every(([, body]) => !('throughSeq' in body) || body.throughSeq <= 302)).toBe(true)
  })

  it('says a message was not found, in a notice, and shows the latest messages instead', async () => {
    api.getConversation.mockResolvedValue(conversation('c1', 10))
    api.locateMessage.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    api.listMessages.mockResolvedValue([message('m9', 9, 'latest')])
    mount('c1', { targetMessageId: 'gone' })
    expect(await screen.findByText('latest')).toBeTruthy()
    expect(await screen.findByText('Message not found')).toBeTruthy()
    expect(document.querySelector('.message-target')).toBeNull()
  })
})

describe('a read that fails is tried again (PFI-267)', () => {
  const down = () => new ApiError(502, 'bad_gateway', 'bad gateway')
  /** Lets what is due run; no time passes unless it is given, so a retry that needs a pause stays asleep. */
  const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const settle = async () => { for (let i = 0; i < 5; i += 1) await tick(1) }
  const online = async () => { act(() => { window.dispatchEvent(new Event('online')) }); await settle() }
  let server: Message[]
  let failing: boolean

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(1)
    server = [message('m1', 1, 'one'), message('m2', 2, 'two')]
    failing = false
    api.getConversation.mockImplementation(async () => conversation('c1', 10))
    api.listMessages.mockImplementation(async (_id: string, query: { beforeSeq?: number; limit?: number } = {}) => {
      if (failing) throw down()
      const seen = server.filter((item) => query.beforeSeq === undefined || item.streamSeq < query.beforeSeq)
      return seen.slice(-(query.limit ?? 50))
    })
  })
  afterEach(() => { vi.useRealTimers() })

  async function open() {
    mount()
    await settle()
    expect(screen.getByText('two')).toBeTruthy()
  }
  const receive = async (seq: number, messageId: string, kind: string) => {
    act(() => { FakeSocket.sockets[0]?.receive(frame(change(seq, messageId, kind))) })
    await settle()
  }

  it('applies a deletion, then a new message behind it, once the reads answer again, one batch after the other', async () => {
    await open()
    failing = true
    server = [server[0] as Message, message('m2', 2, '', { deleted: true, version: 2 })]
    await receive(11, 'm2', 'deleted')
    expect(screen.getByText('two')).toBeTruthy()
    const reads = api.listMessages.mock.calls.length
    server = [...server, message('m3', 3, 'three')]
    await receive(12, 'm3', 'created')
    // The second batch waits behind the first: nothing is read for it yet.
    expect(api.listMessages.mock.calls.length).toBe(reads)
    failing = false
    await tick(1_000)
    await settle()
    expect(screen.queryByText('two')).toBeNull()
    expect(screen.getByText('three')).toBeTruthy()
  })

  it('reads at once when the browser is online again', async () => {
    await open()
    failing = true
    server = [server[0] as Message, message('m2', 2, 'two, edited', { version: 2 })]
    await receive(11, 'm2', 'edited')
    failing = false
    await online()
    expect(screen.getByText('two, edited')).toBeTruthy()
  })

  it('stops at "cannot open" and asks no more', async () => {
    const gone = vi.fn()
    mount('c1', {}, gone)
    await settle()
    api.listMessages.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    await receive(11, 'm2', 'edited')
    const reads = api.listMessages.mock.calls.length
    await tick(60_000)
    expect(gone).toHaveBeenCalled()
    expect(api.listMessages.mock.calls.length).toBe(reads)
  })

  it('tries the first read of the conversation by itself and then opens the socket', async () => {
    api.getConversation.mockImplementationOnce(async () => { throw down() })
    mount()
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('Could not load the conversation.')
    expect(FakeSocket.sockets).toHaveLength(0)
    await tick(1_000)
    await settle()
    expect(screen.getByText('two')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(FakeSocket.sockets).toHaveLength(1)
  })

  it('reads the history again when the person asks, and gives the focus to the messages', async () => {
    failing = true
    mount()
    await settle()
    const button = screen.getByRole('button', { name: 'Try again' })
    failing = false
    act(() => { button.click() })
    await settle()
    expect(screen.getByText('two')).toBeTruthy()
    expect(document.activeElement?.textContent).toContain('two')
  })

  it('does not repeat a refusal', async () => {
    api.getConversation.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    mount()
    await settle()
    await tick(60_000)
    expect(api.getConversation).toHaveBeenCalledTimes(1)
  })

  it('starts again from the conversation as it is when the changes are no longer held', async () => {
    await open()
    api.listChanges.mockRejectedValue(new ApiError(409, 'resync_required', 'resync required'))
    api.getConversation.mockImplementation(async () => conversation('c1', 90))
    server = [...server, message('m3', 3, 'three')]
    act(() => { FakeSocket.sockets[0]?.receive({ v: 1, type: 'resync_required' }) })
    await settle()
    expect(screen.getByText('three')).toBeTruthy()
    act(() => { FakeSocket.sockets[0]?.end(1006) })
    await tick(30_000)
    await settle()
    expect(await sentHellosNow()).toContain(90)
  })
  const sentHellosNow = async () => FakeSocket.sockets.flatMap((socket) => socket.sent.map((payload) => (JSON.parse(payload) as { afterChangeSeq?: number }).afterChangeSeq))
})
