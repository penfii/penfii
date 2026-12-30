// @vitest-environment jsdom
import { onlineManager, type QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConversationCounts, Space } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getConversationCounts: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { DEFAULT_STALE_MS, setNoticesUp } from '../../data/freshness'
import { queryKeys } from '../../data/queryKeys'
import { ofLostProject } from '../../data/accessCatchUp'
import { applyCounts, countOnReturn, unreadChanged } from './spaceCounts'
import { createQueryClient } from '../../data/queryClient'

// PFI-222: unread counts and DM previews go into the Space without reading it, and end as a read of it would.

const channel = (id: string, unreadCount = 0) => ({ id, conversationId: id, name: id, unreadCount }) as Space['channels'][number]
const dm = (id: string, lastMessageAt: string | null, more: Partial<Space['dms'][number]> = {}) =>
  ({ id, conversationId: id, peers: [], lastMessageSeq: lastMessageAt ? 1 : 0, lastMessagePreview: lastMessageAt ? id : null, lastMessageAt, unreadCount: 0, ...more }) as Space['dms'][number]
type ConversationCount = ConversationCounts['items'][number]
const count = (conversationId: string, unreadCount: number, lastMessageAt: string | null = null, lastMessagePreview: string | null = null): ConversationCount =>
  ({ conversationId, unreadCount, lastMessageAt, lastMessagePreview })

const EARLY = '2026-01-01T10:00:00Z'
const LATE = '2026-01-01T11:00:00Z'
const KEY = queryKeys.space('w')
const seeded = (): Space => ({ teams: [], projects: [], channels: [channel('c', 1)], dms: [dm('a', LATE), dm('b', EARLY), dm('new', null)] })

/** The answers asked for, to be given by the test in the order it wants. */
let asked: Array<{ ids: string[]; answer: (items: ConversationCount[]) => Promise<void>; fail: () => Promise<void> }>
/** Lets what an answer set off run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

let client: QueryClient
let spaceReads: Array<(space: Space) => Promise<void>>

/** A Space on screen, read once. */
async function onScreen(space = seeded(), staleTime = Infinity): Promise<void> {
  const observer = new QueryObserver<Space>(client, {
    queryKey: KEY,
    queryFn: () => new Promise<Space>((resolve) => spaceReads.push(async (value) => { resolve(value); await settle() })),
    staleTime,
  })
  observer.subscribe(() => undefined)
  await spaceReads[0]?.(space)
}

const held = () => client.getQueryData<Space>(KEY) as Space

beforeEach(() => {
  client = createQueryClient()
  asked = []
  spaceReads = []
  api.getConversationCounts.mockReset().mockImplementation((_workspaceId: string, ids: string[]) => new Promise<ConversationCounts>((resolve, reject) => {
    asked.push({
      ids,
      answer: async (items) => { resolve({ items }); await settle() },
      fail: async () => { reject(new Error('down')); await settle() },
    })
  }))
})

describe('counting conversations into the Space', () => {
  it('asks about the conversations named, replaces their counts and orders the DMs as the server does', async () => {
    await onScreen()
    const readAt = client.getQueryState(KEY)?.dataUpdatedAt
    unreadChanged(client, ['c', 'a', 'b', 'new'])
    expect(asked.map((item) => item.ids)).toEqual([['c', 'a', 'b', 'new']])
    await asked[0]?.answer([count('c', 3), count('a', 0, LATE, 'a'), count('b', 2, '2026-01-01T12:00:00Z', 'newest'), count('new', 0)])
    expect(held().channels[0]?.unreadCount).toBe(3)
    expect(held().dms.map((item) => [item.id, item.unreadCount, item.lastMessagePreview])).toEqual([['b', 2, 'newest'], ['a', 0, 'a'], ['new', 0, null]])
    expect(spaceReads).toHaveLength(1)
    // Not an answer of the Space: what waits for one after an access change still waits.
    expect(client.getQueryState(KEY)?.dataUpdatedAt).toBe(readAt)
    expect(ofLostProject(client, { queryKey: ['doc-tree', 'w', 'gone'] }, (readAt ?? 0) + 1)).toBe(false)
  })

  it('leaves what it was not asked about alone', async () => {
    await onScreen()
    applyCounts(client, 'w', ['c'])
    await asked[0]?.answer([count('c', 0)])
    expect(held().channels[0]?.unreadCount).toBe(0)
    expect(held().dms).toEqual(seeded().dms)
  })

  it('never has two counts on the wire, so an older one cannot arrive last', async () => {
    await onScreen()
    applyCounts(client, 'w', ['c'])
    // A message counted, then the person marked the channel unread before the answer came.
    applyCounts(client, 'w', ['c'])
    applyCounts(client, 'w', ['c'])
    expect(asked).toHaveLength(1)
    await asked[0]?.answer([count('c', 2)])
    expect(asked).toHaveLength(2)
    await asked[1]?.answer([count('c', 7)])
    expect(asked).toHaveLength(2)
    expect(held().channels[0]?.unreadCount).toBe(7)
  })

  it('drops an answer that a whole read of the Space overtook, and reads the Space', async () => {
    await onScreen()
    applyCounts(client, 'w', ['c'])
    void client.invalidateQueries({ queryKey: KEY })
    await spaceReads[1]?.({ ...seeded(), channels: [channel('c', 9)] })
    await asked[0]?.answer([count('c', 2)])
    expect(held().channels[0]?.unreadCount).toBe(9)
    expect(spaceReads).toHaveLength(3)
  })

  it('counts after a read of the Space that is on the wire, and does not start it over', async () => {
    await onScreen()
    void client.invalidateQueries({ queryKey: KEY })
    applyCounts(client, 'w', ['c'])
    unreadChanged(client, ['a'])
    expect(asked).toEqual([])
    // Answered as before the message.
    await spaceReads[1]?.({ ...seeded(), channels: [channel('c', 1)] })
    expect(asked.map((item) => item.ids)).toEqual([['c']])
    await asked[0]?.answer([count('c', 2)])
    expect(asked.map((item) => item.ids)).toEqual([['c'], ['a']])
    expect(held().channels[0]?.unreadCount).toBe(2)
    expect(spaceReads).toHaveLength(2)
  })

  it('waits for the read that took the place of the one on the wire, and counts once', async () => {
    await onScreen()
    void client.invalidateQueries({ queryKey: KEY })
    applyCounts(client, 'w', ['c'])
    void client.invalidateQueries({ queryKey: KEY })
    await settle()
    await spaceReads[2]?.({ ...seeded(), channels: [channel('c', 4)] })
    expect(held().channels[0]?.unreadCount).toBe(4)
    expect(asked.map((item) => item.ids)).toEqual([['c']])
    await asked[0]?.answer([count('c', 5)])
    expect(held().channels[0]?.unreadCount).toBe(5)
    expect(spaceReads).toHaveLength(3)
  })

  it('lets a first read finish, then reads again', async () => {
    const observer = new QueryObserver<Space>(client, { queryKey: KEY, queryFn: () => new Promise<Space>((resolve) => spaceReads.push(async (value) => { resolve(value); await settle() })) })
    observer.subscribe(() => undefined)
    applyCounts(client, 'w', ['c'])
    expect(spaceReads).toHaveLength(1)
    await spaceReads[0]?.(seeded())
    expect(spaceReads).toHaveLength(2)
    expect(asked).toEqual([])
  })

  it('only marks a Space nobody shows as stale', () => {
    client.setQueryData(KEY, seeded())
    applyCounts(client, 'w', ['c'])
    expect(asked).toEqual([])
    expect(client.getQueryState(KEY)?.isInvalidated).toBe(true)
  })

  it.each([
    ['a conversation is not answered', ['c'], []],
    ['a DM nothing was said in gets its first message', ['new'], [count('new', 1, LATE, 'hi')]],
    ['a DM loses its last text', ['a'], [count('a', 0)]],
  ])('reads the whole Space when %s', async (_name, ids, items) => {
    await onScreen()
    applyCounts(client, 'w', ids)
    await asked[0]?.answer(items)
    expect(held()).toEqual(seeded())
    expect(spaceReads).toHaveLength(2)
  })

  it('reads the whole Space when the counts cannot be read, and counts again afterwards', async () => {
    await onScreen()
    applyCounts(client, 'w', ['c'])
    applyCounts(client, 'w', ['a'])
    await asked[0]?.fail()
    expect(spaceReads).toHaveLength(2)
    // What had queued up is covered by that read.
    expect(asked).toHaveLength(1)
    await spaceReads[1]?.(seeded())
    applyCounts(client, 'w', ['c'])
    expect(asked).toHaveLength(2)
  })

  it('reads the Space for a conversation it does not list, such as a channel made since', async () => {
    await onScreen()
    unreadChanged(client, ['c', 'made-since'])
    expect(spaceReads).toHaveLength(2)
    expect(asked).toEqual([])
  })

  it('reads the Space when the notice names nothing', async () => {
    await onScreen()
    unreadChanged(client, undefined)
    expect(spaceReads).toHaveLength(2)
    expect(asked).toEqual([])
  })

  it('leaves the Space on screen alone for a conversation of another Workspace held', async () => {
    client.setQueryData(queryKeys.space('other'), { teams: [], projects: [], channels: [channel('theirs')], dms: [] })
    await onScreen()
    unreadChanged(client, ['theirs'])
    expect(spaceReads).toHaveLength(1)
    expect(asked).toEqual([])
    expect(client.getQueryState(queryKeys.space('other'))?.isInvalidated).toBe(true)
  })
})

// What this person read elsewhere is not pushed, and a focus within the Space's fresh time reads nothing.
describe('coming back to the tab', () => {
  const listed = ['c', 'a', 'b', 'new']
  /** What a browser fires when the person returns. */
  const comeBack = async () => {
    window.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    await settle()
  }
  let stop: () => void

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    setNoticesUp(true)
    // As in the app: the counting listens from a screen's effect, the query client from the provider around it.
    stop = countOnReturn(client)
    client.mount()
  })
  afterEach(() => {
    stop()
    client.unmount()
    onlineManager.setOnline(true)
    vi.useRealTimers()
  })

  it('counts the listed conversations once, without reading a Space that is current', async () => {
    await onScreen(seeded(), DEFAULT_STALE_MS)
    vi.setSystemTime(Date.now() + DEFAULT_STALE_MS - 1)
    await comeBack()
    expect(asked.map((request) => request.ids)).toEqual([listed])
    expect(spaceReads).toHaveLength(1)
  })

  it('leaves an old Space to the read the focus makes', async () => {
    await onScreen(seeded(), DEFAULT_STALE_MS)
    vi.setSystemTime(Date.now() + DEFAULT_STALE_MS)
    await comeBack()
    expect(spaceReads).toHaveLength(2)
    expect(asked).toEqual([])
  })

  it('asks nothing while reads are held, as during a sign-out', async () => {
    await onScreen(seeded(), DEFAULT_STALE_MS)
    onlineManager.setOnline(false)
    await comeBack()
    expect(asked).toEqual([])
  })
})

describe('a notice that names its Workspace (PFI-243)', () => {
  it('asks nothing for a Workspace this tab holds no Space of', async () => {
    await onScreen()
    unreadChanged(client, ['elsewhere'], 'other')
    await settle()
    expect(asked).toHaveLength(0)
    expect(spaceReads).toHaveLength(1)
    expect(client.getQueryState(KEY)?.isInvalidated).toBe(false)
  })

  it('counts into that Space, and reads only it for a conversation it does not list', async () => {
    await onScreen()
    client.setQueryData(queryKeys.space('other'), seeded())
    unreadChanged(client, ['c'], 'w')
    expect(asked.map((item) => item.ids)).toEqual([['c']])
    await asked[0]?.answer([count('c', 3)])
    unreadChanged(client, ['made-since'], 'w')
    await settle()
    expect(spaceReads).toHaveLength(2)
    expect(client.getQueryState(queryKeys.space('other'))?.isInvalidated).toBe(false)
  })

  it('reads a Space again after its first read, which may have been answered before the message', async () => {
    const observer = new QueryObserver<Space>(client, { queryKey: KEY, queryFn: () => new Promise<Space>((resolve) => spaceReads.push(async (value) => { resolve(value); await settle() })) })
    observer.subscribe(() => undefined)
    unreadChanged(client, ['c'], 'w')
    await spaceReads[0]?.(seeded())
    expect(spaceReads).toHaveLength(2)
  })
})
