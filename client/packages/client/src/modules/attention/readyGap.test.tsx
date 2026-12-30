import { QueryClient, QueryClientProvider, QueryObserver, type QueryKey } from '@tanstack/react-query'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { followFirstReads } from '../../data/firstReads'
import { trackFetchStarts } from '../../data/accessCatchUp'
import { useUserSocket } from './useUserSocket'

// PFI-344: what changed between a read of the screen and the moment the server began to send notices. The order is made here:
// the reads are sent, the change happens (the server's answers differ from then on), and only then the socket says `ready`.

class FakeSocket {
  static last: FakeSocket | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.last = this
  }
  close() {}
  say(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

function Probe() {
  useUserSocket()
  return null
}

const ME_AT = 1_000_000
const SPACE = queryKeys.space('w1')
const LISTS: Record<string, QueryKey> = {
  'the Inbox': ['inbox', 'w1', 'all', 'open'],
  'the Inbox count': ['inbox-unread', 'w1'],
  'My Work': ['scope-dataset', 'w1', { kind: 'WORKSPACE' }, 'ASSIGNED', []],
  'the Home work list': ['home-work', 'w1'],
  'the Doc tree': ['doc-tree', 'w1', 'all'],
}
/** What the frame has no business with: it is told by its own socket, or moves only with access. */
const OTHERS: Record<string, QueryKey> = { 'an open Ticket': ['ticket', 't1'], 'the Doc home': ['doc-home', 'w1', 'all'] }
const space = (unreadCount: number) => ({ teams: [], projects: [], channels: [{ conversationId: 'c1', unreadCount }], dms: [] })

/** A screen whose reads end when the test says so. */
function screenOf(client: QueryClient, queryKey: QueryKey, value: (read: number) => unknown = (read) => read) {
  const reads: Array<() => void> = []
  const ask = () => new Promise((resolve) => { const read = reads.length + 1; reads.push(() => resolve(value(read))) })
  const observer = new QueryObserver(client, { queryKey, staleTime: Infinity, retry: false, queryFn: ask })
  return { reads, stop: observer.subscribe(() => undefined) }
}

let client: QueryClient
const stops: Array<() => void> = []
beforeEach(() => {
  FakeSocket.last = null
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(ME_AT)
  client = new QueryClient()
  // As the app's client: its first reads are followed, and every read's start is noted.
  followFirstReads(client)
  trackFetchStarts(client.getQueryCache())
  client.setQueryData(queryKeys.me, { id: 'u1', accessVersion: 'v1' }, { updatedAt: ME_AT })
})
afterEach(() => {
  stops.splice(0).forEach((stop) => stop())
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function socket() {
  render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>)
  await waitFor(() => expect(FakeSocket.last).not.toBeNull())
  return FakeSocket.last!
}
const show = (queryKey: QueryKey, value?: (read: number) => unknown) => {
  const screen = screenOf(client, queryKey, value)
  stops.push(screen.stop)
  return screen
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))
const ready = (live: FakeSocket) => {
  vi.setSystemTime(ME_AT + 500)
  live.say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
}

describe('the first user.ready reads again what was asked before it', () => {
  it.each(['answered before ready', 'still on its way at ready'])('the Inbox, its count, the work lists, the Doc tree and the counts, read %s', async (state) => {
    const counts = vi.spyOn(api, 'getConversationCounts').mockResolvedValue({ items: [{ conversationId: 'c1', unreadCount: 3, lastMessagePreview: null, lastMessageAt: null }] })
    const live = await socket()
    vi.setSystemTime(ME_AT + 100)
    const lists = Object.values(LISTS).map((key) => show(key))
    const others = Object.values(OTHERS).map((key) => show(key))
    const whole = show(SPACE, () => space(0))
    const answer = () => [...lists, ...others, whole].forEach((screen) => screen.reads[0]!())
    if (state === 'answered before ready') {
      answer()
      await settled()
      ready(live)
    } else {
      ready(live)
      await settled()
      for (const screen of lists) expect(screen.reads, 'the read on its way is not cut off').toHaveLength(1)
      expect(counts).not.toHaveBeenCalled()
      answer()
    }
    // Added by opening the page: one request for each of the five lists, and one of the counts route. Nothing else.
    await waitFor(() => expect(client.getQueryData<ReturnType<typeof space>>(SPACE)?.channels[0]!.unreadCount).toBe(3))
    for (const screen of lists) await waitFor(() => expect(screen.reads).toHaveLength(2))
    lists.forEach((screen) => screen.reads[1]!())
    for (const [index, key] of Object.values(LISTS).entries()) await waitFor(() => expect(client.getQueryData(key), Object.keys(LISTS)[index]).toBe(2))
    await settled()
    for (const screen of lists) expect(screen.reads).toHaveLength(2)
    for (const screen of others) expect(screen.reads).toHaveLength(1)
    expect(whole.reads, 'the Space is not read whole').toHaveLength(1)
    expect(counts.mock.calls).toEqual([['w1', ['c1']]])
  })

  it('reads nothing that no screen shows', async () => {
    const counts = vi.spyOn(api, 'getConversationCounts')
    const live = await socket()
    vi.setSystemTime(ME_AT + 100)
    const shown = show(LISTS['the Home work list']!)
    shown.reads[0]!()
    await settled()
    shown.stop()
    const fetch = vi.fn(() => Promise.resolve(1))
    await client.prefetchQuery({ queryKey: SPACE, queryFn: () => Promise.resolve(space(0)) })
    await client.prefetchQuery({ queryKey: LISTS['the Inbox']!, queryFn: fetch })
    ready(live)
    await settled()
    expect(shown.reads).toHaveLength(1)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(counts).not.toHaveBeenCalled()
    expect(client.getQueryState(LISTS['the Inbox']!)?.isInvalidated, 'read by the next screen that shows it').toBe(true)
  })

  it('leaves what is asked after ready alone', async () => {
    const live = await socket()
    ready(live)
    vi.setSystemTime(ME_AT + 600)
    const lists = Object.values(LISTS).map((key) => show(key))
    lists.forEach((screen) => screen.reads[0]!())
    await settled()
    for (const screen of lists) expect(screen.reads).toHaveLength(1)
  })
})
