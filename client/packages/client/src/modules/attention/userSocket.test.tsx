import { focusManager, QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { ApiError } from '@penfii/api-client'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api'
import { currentFor, setNoticesUp } from '../../data/freshness'
import { queryKeys } from '../../data/queryKeys'
import { ACCESS_FREE, useUserSocket } from './useUserSocket'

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

/** A Space as the server answers it, both lists of conversations always there; `marker` tells one answer from another. */
const aSpace = (marker?: string, projects: object[] = []) => ({ teams: [], projects, channels: [], dms: [], ...(marker ? { marker } : {}) })

// Every client of a test ends with it: a read still on its way would be followed up in a later one.
const clients: QueryClient[] = []

function open(seed?: (client: QueryClient) => void) {
  const client = new QueryClient()
  clients.push(client)
  seed?.(client)
  const spy = vi.spyOn(client, 'invalidateQueries')
  render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  )
  return { client, spy, socket: async () => { await waitFor(() => expect(FakeSocket.last).not.toBeNull()); return FakeSocket.last as FakeSocket } }
}

beforeEach(() => {
  FakeSocket.last = null
  vi.stubGlobal('WebSocket', FakeSocket)
})
afterEach(async () => {
  cleanup()
  for (const client of clients.splice(0)) {
    await client.cancelQueries()
    client.clear()
  }
})

describe('the signed-in person’s socket', () => {
  it('reads the channel list again when it hears the channels changed', async () => {
    const { spy, socket } = open()
    ;(await socket()).say({ v: 1, type: 'space.changed' })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.space })
    expect(spy).not.toHaveBeenCalledWith({ queryKey: queryKeys.all.inbox })
  })

  it('reads the recent visits again when a place was archived, trashed or restored (space.changed)', async () => {
    const keys = [['recent-visits', 'w1', 'all', 5], ['recent-visit-settings', 'w1']]
    const { client, socket } = open((c) => { for (const key of [...keys, ['doc', 'd1']]) c.setQueryData(key, []) })
    ;(await socket()).say({ v: 1, type: 'space.changed' })
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true)
    // PFI-201: anything else held may show what is no longer the person's: marked, for the next screen that uses it.
    expect(client.getQueryState(['doc', 'd1'])?.isInvalidated).toBe(true)
  })

  it('counts the unread messages again on unread.changed, without the access re-check space.changed brings', async () => {
    // A Space nobody shows is marked stale rather than counted into.
    const { client, spy, socket } = open((c) => c.setQueryData(queryKeys.space('w1'), { teams: [], projects: [], channels: [], dms: [] }))
    ;(await socket()).say({ v: 1, type: 'unread.changed', conversationIds: ['c1'] })
    expect(client.getQueryState(queryKeys.space('w1'))?.isInvalidated).toBe(true)
    expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.all.inbox }))
  })

  it('leaves the Spaces of other Workspaces alone when unread.changed names one (PFI-243)', async () => {
    const { client, socket } = open((c) => c.setQueryData(queryKeys.space('w1'), { teams: [], projects: [], channels: [], dms: [] }))
    ;(await socket()).say({ v: 1, type: 'unread.changed', workspaceId: 'w2', conversationIds: ['c1'] })
    expect(client.getQueryState(queryKeys.space('w1'))?.isInvalidated).toBe(false)
  })

  it('takes nothing as current from a close until the next user.ready is handled', async () => {
    const up = () => currentFor(1)() === 1
    setNoticesUp(true)
    const { socket } = open()
    const first = await socket()
    expect(up(), 'still connecting for the first time').toBe(true)
    first.say({ v: 1, type: 'user.ready' })
    expect(up()).toBe(true)
    first.onclose?.({ code: 1006 })
    expect(up(), 'closed').toBe(false)
    await waitFor(() => expect(FakeSocket.last).not.toBe(first), { timeout: 5000 })
    expect(up(), 'connecting again').toBe(false)
    ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'user.ready' })
    expect(up()).toBe(true)
    cleanup()
    expect(up(), 'no socket at all').toBe(false)
  })

  it('counts a first connection that fails as down', async () => {
    setNoticesUp(true)
    const { socket } = open()
    ;(await socket()).onclose?.({ code: 1006 })
    expect(currentFor(1)()).toBe(0)
  })

  it('still reads the Inbox on inbox.changed, and leaves the channel list alone', async () => {
    const { spy, socket } = open()
    ;(await socket()).say({ v: 1, type: 'inbox.changed' })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.inbox })
    expect(spy).not.toHaveBeenCalledWith({ queryKey: queryKeys.all.space })
  })

  it('catches up on the first ready and again after reconnect, since either connection may have missed a notice', async () => {
    const { spy, socket } = open()
    const first = await socket()
    first.say({ v: 1, type: 'user.ready' })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.space })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.inbox })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.inboxUnread })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.ticket })
    first.onclose?.({ code: 1006 })
    await waitFor(() => expect(FakeSocket.last).not.toBe(first), { timeout: 5000 })
    ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'user.ready' })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.space })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.inbox })
    // A role given or taken closes this socket; an open Ticket (also one opened from the Inbox, with no Board socket) asks again.
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.ticket })
  })

  // A role given or taken changes which Docs the tree, the Docs home and the recent list hold; no Doc socket is open for a tree.
  it('reads the Docs tree, home, recent and activity again when the socket opens again after a role change, and leaves other Doc data alone', async () => {
    const keys = [['doc-tree', 'w1', 'all'], ['doc-home', 'w1'], ['doc-recent', 'w1'], ['doc-activity', 'w1', 'all', 'any', 'all']]
    const read = vi.fn(async () => [])
    const { client, socket } = open((c) => {
      for (const key of [...keys, ['doc', 'd1']]) c.setQueryData(key, [])
      new QueryObserver(c, { queryKey: ['doc', 'd1'], queryFn: read, staleTime: Infinity }).subscribe(() => {})
    })
    const invalidated = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    const first = await socket()
    first.say({ v: 1, type: 'user.ready' })
    for (const key of keys) expect(invalidated(key), 'after the first ready ' + JSON.stringify(key)).toBe(true)
    first.onclose?.({ code: 1006 })
    await waitFor(() => expect(FakeSocket.last).not.toBe(first), { timeout: 5000 })
    ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'user.ready' })
    for (const key of keys) expect(invalidated(key), 'after reconnect ' + JSON.stringify(key)).toBe(true)
    expect(invalidated(['doc', 'd1']), 'marked for the next screen that uses it (PFI-201)').toBe(true)
    expect(read, 'an open page has its own socket, which reads it').not.toHaveBeenCalled()
  })

  // PFI-346: a history window shows past texts, with the references the person could see when they were read.
  it('reads an open history again when the socket opens again after a role change', async () => {
    const read = vi.fn(async () => [])
    const keys = [queryKeys.docVersions('d1'), queryKeys.docVersion('d1', 1), queryKeys.docRecords('d1'), queryKeys.docRecord('d1', 'r1'), queryKeys.ticketSnapshot('t1', 1)]
    const { socket } = open((c) => {
      for (const key of keys) {
        c.setQueryData(key, [])
        new QueryObserver(c, { queryKey: key, queryFn: read, staleTime: Infinity }).subscribe(() => {})
      }
    })
    ;(await socket()).say({ v: 1, type: 'user.ready' })
    await waitFor(() => expect(read).toHaveBeenCalledTimes(keys.length))
  })

  // PFI-201: a Board stays current for minutes, and a role change ends its Project socket without reading it again.
  it('reads the Board again after a role change', async () => {
    const { client, socket } = open((c) => { c.setQueryData(queryKeys.projectBoard('p1'), {}) })
    ;(await socket()).say({ v: 1, type: 'user.ready' })
    expect(client.getQueryState(queryKeys.projectBoard('p1'))?.isInvalidated).toBe(true)
  })

  // A designation or a role changes what these answers allow; the screen that holds one is read again at once.
  it('reads again every open answer that says what the person may do, and not those of a Project they lost', async () => {
    const keys = [
      ['project-pins', 'kept'], ['project-planning', 'kept'], ['project-calendar', 'kept'], ['project-schedule', 'kept'],
      ['ticket-dependencies', 't1'], ['ticket-comments', 't1'],
      ['ticket-mirrors', 't1'], ['ticket-watchers', 't1'], ['space-trash', 'w1'], ['doc-trash', 'w1', 'all'],
      ['doc-conflicts', 'w1'], ['trash-settings', 'w1'], ['team-projects', 'w1', 'team'], ['automation-run', 'r1'],
    ]
    const reads = keys.map(() => vi.fn(async () => ({})))
    const lost = vi.fn(async () => ({}))
    const unavailable = vi.fn(async () => ({}))
    const { client, socket } = open((c) => {
      for (const key of [...keys, ['project-pins', 'lost'], ['channel-lifecycle', 'c1']]) c.setQueryData(key, {})
      c.setQueryData(['space', 'w1'], aSpace(undefined, [{ id: 'kept', participating: true }]))
      c.setQueryData(['me'], { id: 'u1', email: 'a@b.c', displayName: 'A', accessVersion: 'v1' })
    })
    const watch = (queryKey: readonly unknown[], queryFn: () => Promise<unknown>) => new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity, retry: false }).subscribe(() => undefined)
    const stops = [
      ...keys.map((key, index) => watch(key, reads[index]!)),
      watch(['project-pins', 'lost'], lost),
      watch(['channel-lifecycle', 'c1'], unavailable),
      watch(['space', 'w1'], async () => aSpace(undefined, [{ id: 'kept', participating: true }])),
    ]
    ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
    await waitFor(() => expect(reads.filter((read) => read.mock.calls.length === 0).length).toBe(0))
    expect(client.getQueryState(['project-pins', 'lost'])?.isInvalidated).toBe(true)
    expect(lost).not.toHaveBeenCalled()
    // The screen of a channel that cannot be opened: marked old, not asked about again.
    expect(client.getQueryState(['channel-lifecycle', 'c1'])?.isInvalidated).toBe(true)
    expect(unavailable).not.toHaveBeenCalled()
    for (const stop of stops) stop()
  })

  describe('the Docs of one Project, after the access of the person changed', () => {
    // The side list of a Project reads that Project's Docs. A person let out of the Project is told by the Space; the Docs would
    // answer "not found" in the same moment, so they are read again only once the Space has answered, and not for a lost Project.
    const space = (participating: boolean) => ({ projects: [{ id: 'kept', participating: true }, { id: 'lost', participating }], channels: [], dms: [] })
    const setup = (held: ReturnType<typeof space> = space(true)) => {
      let answer!: (value: unknown) => void
      let fail!: (reason: unknown) => void
      const spaceFn = vi.fn(() => new Promise((resolve, reject) => { answer = resolve; fail = reject }))
      const kept = vi.fn(async () => [])
      const lost = vi.fn(async () => [])
      const everyone = vi.fn(async () => [])
      // A `user.ready` with the same version reads again what was read before `me` was. Seeded one after another, that
      // was so whenever the millisecond turned in between (seen on a loaded machine): the Space was then read twice.
      // Here every read of the clock is a new millisecond, and everything held is as old as `me`.
      let tick = Date.now()
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++tick)
      const seeded = { updatedAt: tick }
      const { client, socket } = open((c) => {
        c.setQueryData(['space', 'w1'], held, seeded)
        // Dated after the `ready`: what was read before it is asked again (PFI-344, `readyGap.test.tsx`), which is not this.
        for (const id of ['kept', 'lost', 'all']) c.setQueryData(['doc-tree', 'w1', id], [], { updatedAt: tick + 3_600_000 })
        c.setQueryData(['me'], { id: 'u1', email: 'a@b.c', displayName: 'A', accessVersion: 'v1' }, seeded)
      })
      const watch = (queryKey: readonly unknown[], queryFn: () => Promise<unknown>) => new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity, retry: false }).subscribe(() => undefined)
      const stops = [
        watch(['space', 'w1'], spaceFn),
        watch(['doc-tree', 'w1', 'kept'], kept),
        watch(['doc-tree', 'w1', 'lost'], lost),
        watch(['doc-tree', 'w1', 'all'], everyone),
      ]
      return { client, socket, spaceFn, kept, lost, everyone, answer: (value: unknown) => answer(value), fail: (reason: unknown) => fail(reason), stop: () => { stops.forEach((stop) => stop()); clock.mockRestore() } }
    }

    it.each([
      ['space.changed, which the server sends at once when a Project is trashed', false],
      ['a docs.changed that comes while the Space is being read', true],
    ])('on %s the tree of a Project that is gone is not asked for', async (_, docsNotice) => {
      const t = setup()
      const socket = await t.socket()
      socket.say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
      if (docsNotice) void t.client.invalidateQueries({ queryKey: ['space', 'w1'] })
      else socket.say({ v: 1, type: 'space.changed' })
      if (docsNotice) socket.say({ v: 1, type: 'docs.changed', workspaceId: 'w1' })
      await waitFor(() => expect(t.everyone, 'the Workspace tree is not held back').toHaveBeenCalledTimes(1))
      expect(t.spaceFn).toHaveBeenCalledTimes(1)
      expect([t.kept.mock.calls.length, t.lost.mock.calls.length], 'not before the Space answered').toEqual([0, 0])
      t.answer({ projects: [{ id: 'kept', participating: true }] })
      await waitFor(() => expect(t.kept).toHaveBeenCalledTimes(1))
      expect(t.lost, 'its Docs would answer not found').not.toHaveBeenCalled()
      expect(t.client.getQueryState(['doc-tree', 'w1', 'lost'])?.isInvalidated, 'marked old for a later visit').toBe(true)
      t.stop()
    })

    it('on a reconnect, the access version unchanged, the tree of a Project that went meanwhile is not asked for', async () => {
      const t = setup()
      const socket = await t.socket()
      socket.say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
      expect([t.spaceFn.mock.calls.length, t.lost.mock.calls.length], 'the first ready reads neither').toEqual([0, 0])
      // Trashed while there was no socket: its notice is lost, and a trash moves no access version.
      socket.say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
      await waitFor(() => expect(t.spaceFn).toHaveBeenCalledTimes(1))
      expect([t.kept.mock.calls.length, t.lost.mock.calls.length], 'not before the Space answered').toEqual([0, 0])
      t.answer({ projects: [{ id: 'kept', participating: true }] })
      await waitFor(() => expect(t.kept).toHaveBeenCalledTimes(1))
      expect(t.lost, 'its Docs would answer not found').not.toHaveBeenCalled()
      t.stop()
    })

    it('reads them once the Space has answered, and not for a Project the Space no longer lists me in', async () => {
      const t = setup()
      ;(await t.socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
      await waitFor(() => expect(t.spaceFn).toHaveBeenCalledTimes(1))
      expect(t.everyone, 'the Workspace tree is not held back').toHaveBeenCalledTimes(1)
      expect(t.kept, 'not before the Space answered').not.toHaveBeenCalled()
      expect(t.lost, 'not before the Space answered').not.toHaveBeenCalled()
      t.answer(space(false))
      await waitFor(() => expect(t.kept).toHaveBeenCalledTimes(1))
      expect(t.lost, 'its Docs would answer not found').not.toHaveBeenCalled()
      expect(t.client.getQueryState(['doc-tree', 'w1', 'lost'])?.isInvalidated, 'marked old for a later visit').toBe(true)
      t.stop()
    })

    it('reads them again when the Space read fails, whatever the older Space said (it is no proof that the Project is lost)', async () => {
      // Access was given back while the Space read failed: the Space held from before still says the Project is not taken part in.
      const t = setup(space(false))
      ;(await t.socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
      await waitFor(() => expect(t.spaceFn).toHaveBeenCalledTimes(1))
      t.fail(new Error('offline'))
      await waitFor(() => { expect(t.kept).toHaveBeenCalledTimes(1); expect(t.lost).toHaveBeenCalledTimes(1) })
      t.stop()
    })

    it('reads nothing of a Project that a fresh answer of the Space leaves out', async () => {
      const t = setup()
      ;(await t.socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
      await waitFor(() => expect(t.spaceFn).toHaveBeenCalledTimes(1))
      t.answer({ projects: [{ id: 'kept', participating: true }] })
      await waitFor(() => expect(t.kept).toHaveBeenCalledTimes(1))
      expect(t.lost, 'its Docs would answer not found').not.toHaveBeenCalled()
      expect(t.client.getQueryState(['doc-tree', 'w1', 'lost'])?.isInvalidated).toBe(true)
      t.stop()
    })

    it('reads them all once the Space has answered when the person still takes part in every Project', async () => {
      const t = setup()
      ;(await t.socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
      await waitFor(() => expect(t.spaceFn).toHaveBeenCalledTimes(1))
      t.answer(space(true))
      await waitFor(() => { expect(t.kept).toHaveBeenCalledTimes(1); expect(t.lost).toHaveBeenCalledTimes(1) })
      t.stop()
    })

    it.each([
      ['another role in the Project', true, 1],
      ['a Project taken away', false, 0],
    ])('reads the open Board only after the Space has answered: %s', async (_name, stillIn, reads) => {
      const board = vi.fn(async () => ({}))
      const t = setup()
      t.client.setQueryData(['project-board', 'lost'], {})
      const stop = new QueryObserver(t.client, { queryKey: ['project-board', 'lost'], queryFn: board, staleTime: Infinity }).subscribe(() => {})
      ;(await t.socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
      await waitFor(() => expect(t.spaceFn).toHaveBeenCalledTimes(1))
      expect(board, 'not before the Space answered').not.toHaveBeenCalled()
      t.answer(space(stillIn))
      await waitFor(() => expect(t.kept).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(board).toHaveBeenCalledTimes(reads))
      expect(t.client.getQueryState(['project-board', 'lost'])?.isInvalidated, 'what was not read stays marked').toBe(!stillIn)
      stop()
      t.stop()
    })
  })

  // What a role or Team change moves, besides the Docs: each list a person may have open reads again when the socket opens again.
  const LISTS: Array<[string, readonly unknown[]]> = [
    ['My Work (the scope data of a Work screen)', ['scope-dataset', 'w1', { kind: 'me' }, 'all', []]],
    ['the Home work list', ['home-work', 'w1']],
    ['the favourites', ['favorites', 'w1']],
    ['saved for later', ['later', 'w1', 'OPEN']],
    ['search results', ['search', 'w1', 'login', 'all']],
    ['the command palette results', ['palette', 'w1', 'login']],
    ['a Project’s saved views', ['project-views', 'p1']],
    ['a wide saved view list (My Work, a Team)', ['wide-views', 'ME', 'me']],
    ['the recent visits', ['recent-visits', 'w1', 'all', 5]],
    ['the recent visits setting and its count', ['recent-visit-settings', 'w1']],
  ]
  it.each(LISTS)('reads %s on the first ready so a role or Team change during initial reads is caught up', async (_name, key) => {
    const { client, socket } = open((c) => c.setQueryData(key, []))
    const first = await socket()
    first.say({ v: 1, type: 'user.ready' })
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })

  // PFI-137: the version of what the person may read, from `GET /v1/me` and from `user.ready`.
  describe('with the access version of the server', () => {
    const ME_AT = 1_000_000
    const person = (accessVersion?: string) => ({ id: 'u1', email: 'a@b.c', displayName: 'A', accessVersion })
    const seeded = (version: string | undefined, reads: Array<[readonly unknown[], number]> = []) => (c: QueryClient) => {
      if (version !== undefined) c.setQueryData(queryKeys.me, person(version), { updatedAt: ME_AT })
      for (const [key, at] of reads) c.setQueryData(key, key[0] === 'space' ? aSpace() : [], { updatedAt: at })
    }
    const SPACE = ['space', 'w1'] as const
    const TICKET = ['ticket', 't1'] as const
    const DOCS = ['doc-tree', 'w1', 'all'] as const
    const invalidated = (client: QueryClient, key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    const everything = [SPACE, TICKET, DOCS, ['inbox', 'w1', 'all', 'open'], ['inbox-unread', 'w1']]

    it('reads nothing again on the first ready when the version is the one /v1/me gave', async () => {
      const { client, socket } = open(seeded('v1', everything.map((key) => [key, ME_AT + 5] as [readonly unknown[], number])))
      const announced = vi.fn()
      window.addEventListener('penfii:access-changed', announced)
      ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
      window.removeEventListener('penfii:access-changed', announced)
      // Nothing for access. What no notice could tell before this `ready` is read again (PFI-344, `readyGap.test.tsx`).
      for (const key of [SPACE, TICKET]) expect(invalidated(client, key), JSON.stringify(key)).toBe(false)
      expect(announced).not.toHaveBeenCalled()
    })

    it('reads an answer that was read before /v1/me again, and leaves a read in flight and a later one alone', async () => {
      const { client, socket } = open(seeded('v1', [[SPACE, ME_AT - 5], [TICKET, ME_AT + 5], [DOCS, 0]]))
      ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
      expect(invalidated(client, SPACE), 'finished before the version was seen').toBe(true)
      expect(invalidated(client, TICKET), 'finished after it').toBe(false)
      expect(invalidated(client, DOCS), 'no answer yet: a read that is on its way').toBe(false)
    })

    // The server computes the version somewhere between the request of /v1/me and its answer, so a read is trusted by when it
    // was SENT, not by when it finished: one sent before the answer may have been answered by the server before a change that
    // the version includes (a removal), and still arrive after /v1/me. The order is made here, not waited for.
    describe('judges a read by when it was sent', () => {
      afterEach(() => vi.useRealTimers())
      const deferred = () => {
        let resolve: (value: unknown) => void = () => undefined
        const promise = new Promise<unknown>((done) => { resolve = done })
        return { promise, resolve }
      }

      it('reads again an answer that was sent before /v1/me answered and arrived after it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(ME_AT - 100)
        const { client, socket } = open(seeded('v1'))
        const answer = deferred()
        const read = client.fetchQuery({ queryKey: SPACE, queryFn: () => answer.promise })
        vi.setSystemTime(ME_AT + 100)
        answer.resolve(aSpace())
        await read
        expect(client.getQueryState(SPACE)?.dataUpdatedAt, 'it finished after /v1/me').toBeGreaterThan(ME_AT)
        ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
        expect(invalidated(client, SPACE)).toBe(true)
      })

      it('also reads again one sent before /v1/me answered that is still on its way', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(ME_AT - 100)
        const { client, socket } = open(seeded('v1'))
        const answer = deferred()
        const read = client.fetchQuery({ queryKey: SPACE, queryFn: () => answer.promise })
        vi.setSystemTime(ME_AT + 100)
        ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
        expect(invalidated(client, SPACE)).toBe(true)
        answer.resolve(aSpace())
        await read.catch(() => undefined)
      })

      // A first read has no answer to replace, so asking for it again would only wait for the read on its way (PFI-121 in WebKit:
      // a person removed while the page opened was shown the Workspace, from a Space read the server began before the removal).
      it.each([
        ['the version moved', ME_AT + 10, 'v2'],
        ['the read was sent before /v1/me answered', ME_AT - 100, 'v1'],
      ])('reads the Space afresh when its first read is on its way and %s, and keeps the new answer', async (_name, sentAt, version) => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(sentAt)
        const { client, socket } = open(seeded('v1'))
        const answers = [deferred(), deferred()]
        const spaceFn = vi.fn(() => answers[spaceFn.mock.calls.length - 1].promise)
        const stop = new QueryObserver(client, { queryKey: SPACE, queryFn: spaceFn, retry: false }).subscribe(() => undefined)
        await waitFor(() => expect(spaceFn).toHaveBeenCalledTimes(1))
        vi.setSystemTime(ME_AT + 100)
        ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: version })
        await waitFor(() => expect(spaceFn).toHaveBeenCalledTimes(2))
        answers[1].resolve(aSpace('after'))
        answers[0].resolve(aSpace('before'))
        await waitFor(() => expect(client.getQueryData(SPACE)).toEqual(aSpace('after')))
        await Promise.resolve()
        expect(client.getQueryData(SPACE), 'the read sent before is not taken').toEqual(aSpace('after'))
        stop()
      })

      it('leaves a first read of the Space sent after /v1/me alone when the version is the same', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(ME_AT + 10)
        const { client, socket } = open(seeded('v1'))
        const answer = deferred()
        const spaceFn = vi.fn(() => answer.promise)
        const stop = new QueryObserver(client, { queryKey: SPACE, queryFn: spaceFn, retry: false }).subscribe(() => undefined)
        await waitFor(() => expect(spaceFn).toHaveBeenCalledTimes(1))
        ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
        answer.resolve(aSpace('only'))
        await waitFor(() => expect(client.getQueryData(SPACE)).toEqual(aSpace('only')))
        // What follows the read (PFI-344 counts from it) ends inside the test.
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(spaceFn).toHaveBeenCalledTimes(1)
        stop()
      })

      it('leaves one sent after /v1/me answered alone, whether it finished or is on its way', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(ME_AT + 10)
        const { client, socket } = open(seeded('v1'))
        const finished = deferred()
        const onItsWay = deferred()
        const first = client.fetchQuery({ queryKey: SPACE, queryFn: () => finished.promise })
        const second = client.fetchQuery({ queryKey: TICKET, queryFn: () => onItsWay.promise })
        vi.setSystemTime(ME_AT + 500)
        finished.resolve(aSpace())
        await first
        ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
        expect(invalidated(client, SPACE), 'finished').toBe(false)
        expect(invalidated(client, TICKET), 'on its way').toBe(false)
        onItsWay.resolve([])
        await second
      })
    })

    it('reads everything that depends on access again when the version moved', async () => {
      const { client, socket } = open(seeded('v1', everything.map((key) => [key, ME_AT + 5] as [readonly unknown[], number])))
      const announced = vi.fn()
      window.addEventListener('penfii:access-changed', announced)
      ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
      window.removeEventListener('penfii:access-changed', announced)
      for (const key of everything) expect(invalidated(client, key), JSON.stringify(key)).toBe(true)
      expect(announced).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['a frame without a version', 'v1', undefined],
      ['no version from /v1/me', undefined, 'v1'],
    ])('reads everything again for %s', async (_name, fromMe, fromReady) => {
      const { client, socket } = open(seeded(fromMe, everything.map((key) => [key, ME_AT + 5] as [readonly unknown[], number])))
      ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: fromReady })
      for (const key of everything) expect(invalidated(client, key), JSON.stringify(key)).toBe(true)
    })

    it('after a reconnect with the same version reads the Inbox, the counts, the work lists and the Doc tree, not the rest', async () => {
      const { client, socket } = open(seeded('v1', everything.map((key) => [key, ME_AT + 5] as [readonly unknown[], number])))
      const first = await socket()
      first.say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
      first.onclose?.({ code: 1006 })
      await waitFor(() => expect(FakeSocket.last).not.toBe(first), { timeout: 5000 })
      ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'user.ready', accessVersion: 'v1' })
      expect(invalidated(client, SPACE)).toBe(true)
      expect(invalidated(client, ['inbox', 'w1', 'all', 'open'])).toBe(true)
      expect(invalidated(client, ['inbox-unread', 'w1'])).toBe(true)
      expect(invalidated(client, TICKET), 'access did not change').toBe(false)
      expect(invalidated(client, DOCS), 'a change of content moves no version (PFI-276)').toBe(true)
    })

    it('compares a reconnect with the version of the last ready, not with the first one', async () => {
      const { client, socket } = open(seeded('v1', everything.map((key) => [key, ME_AT + 5] as [readonly unknown[], number])))
      const first = await socket()
      first.say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
      for (const key of everything) client.setQueryData(key, [], { updatedAt: ME_AT + 10 })
      first.onclose?.({ code: 1006 })
      await waitFor(() => expect(FakeSocket.last).not.toBe(first), { timeout: 5000 })
      ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'user.ready', accessVersion: 'v2' })
      expect(invalidated(client, TICKET), 'v2 is the version this socket already caught up to').toBe(false)
      ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'user.ready', accessVersion: 'v3' })
      expect(invalidated(client, TICKET)).toBe(true)
      expect(invalidated(client, DOCS)).toBe(true)
    })
  })

  // PFI-201: an answer is current for a while, so whatever access may have changed must not be served from the cache.
  describe('marks what is held as out of date when access may have changed', () => {
    // One key of every entry of `queryKeys`, so that a key added later is here without anyone thinking of it.
    const build = (entry: unknown): readonly unknown[] => typeof entry === 'function'
      ? (entry as (...args: unknown[]) => readonly unknown[])('w1', 'w1', ['p1'], ['p1'])
      : entry as readonly unknown[]
    const keys = [...Object.entries(queryKeys).filter(([name]) => name !== 'all').map(([, entry]) => build(entry)), ...Object.values(queryKeys.all).map(build)]
    const seed = (client: QueryClient) => { for (const key of keys) client.setQueryData(key, key[0] === 'space' ? { projects: [] } : {}, { updatedAt: 1 }) }
    const unmarked = (client: QueryClient) => keys.filter((key) => !client.getQueryState(key)?.isInvalidated && !ACCESS_FREE.has(String(key[0])))

    it.each([
      ['a ready with another version', { v: 1, type: 'user.ready', accessVersion: 'new' }],
      ['a ready without a version', { v: 1, type: 'user.ready' }],
      ['space.changed', { v: 1, type: 'space.changed' }],
    ])('every key but the named exceptions, on %s', async (_name, frame) => {
      const { client, socket } = open(seed)
      ;(await socket()).say(frame)
      expect(unmarked(client)).toEqual([])
      expect(client.getQueryState(queryKeys.serverInfo)?.isInvalidated).toBe(false)
    })

    it('what was read before /v1/me, on the first ready with the same version', async () => {
      const { client, socket } = open((c) => { seed(c); c.setQueryData(queryKeys.me, { accessVersion: 'same' }) })
      ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'same' })
      expect(unmarked(client)).toEqual([])
    })

    it('a read that was on the wire, once it is answered', async () => {
      let answer: (value: string) => void = () => {}
      const key = queryKeys.adminMembers('w1')
      const { client, socket } = open((c) => {
        c.setQueryData(key, 'held', { updatedAt: 1 })
        void c.fetchQuery({ queryKey: key, queryFn: () => new Promise<string>((resolve) => { answer = resolve }), staleTime: 0 })
      })
      ;(await socket()).say({ v: 1, type: 'space.changed' })
      answer('answered as before the change')
      await waitFor(() => expect(client.getQueryState(key)?.fetchStatus).toBe('idle'))
      await waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true))
    })

    it('reads an open administration screen at once', async () => {
      const read = vi.fn(async () => 'answer')
      const { socket } = open((c) => {
        for (const key of [queryKeys.adminInvitations('w1'), queryKeys.adminAudit('w1', ''), queryKeys.workspaces]) {
          c.setQueryData(key, 'held')
          new QueryObserver(c, { queryKey: key, queryFn: read, staleTime: Infinity }).subscribe(() => {})
        }
      })
      ;(await socket()).say({ v: 1, type: 'user.ready', accessVersion: 'new' })
      await waitFor(() => expect(read).toHaveBeenCalledTimes(3))
    })
  })
})

describe('a version the heartbeat brought (PFI-240)', () => {
  let visibility: 'visible' | 'hidden' = 'visible'
  beforeEach(() => {
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    // The first `ready` counts the conversations of the Space held (PFI-344). These screens are about the version: no answer.
    vi.spyOn(api, 'getConversationCounts').mockReturnValue(new Promise(() => undefined))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  const space = (over: object = {}, channels: string[] = ['c1']) => ({
    projects: [{ id: 'p', participating: true, canManage: false, canEdit: true, ...over }],
    channels: channels.map((id) => ({ id, conversationId: id })),
    teams: [],
    dms: [],
  })

  /** A signed-in person with a few screens open, their socket ready at version 1. */
  async function screens() {
    const server = { space: space() }
    const reads = {
      favorites: vi.fn(async () => []),
      space: vi.fn(async () => server.space),
      board: vi.fn(async () => ({})),
    }
    const opened = open((c) => c.setQueryData(['me'], { id: 'u1', accessVersion: '1' }))
    const { client, socket } = opened
    const keys = { favorites: ['favorites', 'w'], space: ['space', 'w'], board: ['project-board', 'p'] } as const
    client.setQueryData(keys.favorites, [])
    client.setQueryData(keys.space, space())
    client.setQueryData(keys.board, {})
    client.mount()
    for (const name of ['favorites', 'space', 'board'] as const) {
      new QueryObserver(client, { queryKey: keys[name], queryFn: reads[name], staleTime: Infinity, retry: false }).subscribe(() => undefined)
    }
    let ws = await socket()
    ws.say({ v: 1, type: 'user.ready', accessVersion: '1', heartbeatSec: 15 })
    // What the ready itself read is not counted.
    await waitFor(() => expect(client.isFetching()).toBe(0))
    vi.useFakeTimers()
    for (const read of Object.values(reads)) read.mockClear()
    const beat = async (accessVersion: string) => {
      ws.say({ v: 1, type: 'user.heartbeat', accessVersion, heartbeatSec: 15 })
      await vi.advanceTimersByTimeAsync(5000)
    }
    /** The connection drops and the next one is ready. */
    const reconnect = async (accessVersion: string) => {
      const old = ws
      old.onclose?.({ code: 1006 })
      await vi.advanceTimersByTimeAsync(2000)
      ws = FakeSocket.last as FakeSocket
      expect(ws).not.toBe(old)
      ws.say({ v: 1, type: 'user.ready', accessVersion, heartbeatSec: 15 })
      await vi.advanceTimersByTimeAsync(5000)
    }
    return { client, ws, reads, server, beat, reconnect }
  }
  /** Watches one more query, as a screen would, its first answer already there when `held` is given. */
  const watch = (client: QueryClient, queryKey: readonly string[], queryFn: () => Promise<unknown>, held?: unknown) => {
    if (held !== undefined) client.setQueryData(queryKey, held)
    return new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity, retry: false }).subscribe(() => undefined)
  }
  const counts = (reads: Record<string, { mock: { calls: unknown[] } }>) => Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, read.mock.calls.length]))

  it('asks nothing while the version stays, and reads each list once when it moves', async () => {
    const { reads, beat } = await screens()
    await beat('1')
    await beat('1')
    expect(counts(reads)).toEqual({ favorites: 0, space: 0, board: 0 })
    await beat('2')
    await beat('2')
    expect(counts(reads)).toEqual({ favorites: 1, space: 1, board: 0 })
  })

  it('reads a list whose change a space.changed did not cover: a trashed Ticket in the favourites', async () => {
    const { ws, reads, beat } = await screens()
    ws.say({ v: 1, type: 'space.changed' })
    await vi.advanceTimersByTimeAsync(0)
    expect(reads.favorites).not.toHaveBeenCalled()
    await beat('2')
    expect(reads.favorites).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the right to edit is gone', space({ canEdit: false })],
    ['the person left the Project', space({ participating: false })],
    ['a private channel is gone', space({}, [])],
  ])('reads the Board again when %s', async (_, after) => {
    const { reads, server, beat } = await screens()
    server.space = after
    await beat('2')
    expect(reads.board).toHaveBeenCalledTimes(1)
  })

  it('compares the Board with the Space from before, also over a Space read that failed once', async () => {
    const { reads, server, beat } = await screens()
    server.space = space({ canEdit: false })
    reads.space.mockRejectedValueOnce(new Error('passing'))
    await beat('2')
    expect(reads.board).not.toHaveBeenCalled()
    await beat('2')
    await vi.advanceTimersByTimeAsync(0)
    expect(reads.board).toHaveBeenCalledTimes(1)
  })

  it('does not cancel a read slower than the heartbeats', async () => {
    const { reads, beat } = await screens()
    let answer: (value: never[]) => void = () => undefined
    let signal: AbortSignal | undefined
    reads.favorites.mockImplementation(((context: { signal: AbortSignal }) => {
      signal = context.signal
      return new Promise<never[]>((resolve) => { answer = resolve })
    }) as never)
    await beat('2')
    for (const version of ['3', '4']) {
      await vi.advanceTimersByTimeAsync(10_000)
      await beat(version)
    }
    expect(reads.favorites).toHaveBeenCalledTimes(1)
    expect(signal?.aborted).toBe(false)
    answer([])
    await vi.advanceTimersByTimeAsync(5000)
    expect(reads.favorites).toHaveBeenCalledTimes(2)
  })

  it('asks nothing while the tab is hidden, and reads when it is looked at again', async () => {
    const { reads, beat } = await screens()
    // Coming back also counts the conversations (PFI-222), which is not what is counted here.
    vi.spyOn(api, 'getConversationCounts').mockResolvedValue({ counts: [] } as never)
    visibility = 'hidden'
    focusManager.setFocused(false)
    await beat('2')
    expect(counts(reads)).toEqual({ favorites: 0, space: 0, board: 0 })
    visibility = 'visible'
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(counts(reads)).toEqual({ favorites: 1, space: 1, board: 1 })
    focusManager.setFocused(undefined)
  })

  it('reads the Board when the Space was already read again before the heartbeat came', async () => {
    const { client, reads, server, beat } = await screens()
    await beat('1')
    server.space = space({ canEdit: false })
    await client.refetchQueries({ queryKey: ['space', 'w'] })
    await beat('2')
    expect(reads.board).toHaveBeenCalledTimes(1)
  })

  it('reads every Board of the Workspace when the person’s part in one Project changed', async () => {
    const { client, server, beat } = await screens()
    const other = vi.fn(async () => ({}))
    server.space = { ...space(), projects: [...space().projects, { id: 'q', participating: true, canManage: false, canEdit: true }] }
    await client.refetchQueries({ queryKey: ['space', 'w'] })
    watch(client, ['project-board', 'q'], other, {})
    await beat('1')
    server.space = { ...server.space, projects: [{ ...server.space.projects[0]!, canEdit: false }, server.space.projects[1]!] }
    await beat('2')
    expect(other).toHaveBeenCalledTimes(1)
  })

  it('leaves the Boards alone when the Space is as it was at the old version', async () => {
    const { reads, beat } = await screens()
    await beat('1')
    await beat('2')
    expect(reads.board).not.toHaveBeenCalled()
  })

  it('asks anew for a Board whose first read left before the change', async () => {
    const { client, server, beat } = await screens()
    const answers: Array<(value: unknown) => void> = []
    server.space = { ...space(), projects: [...space().projects, { id: 'q', participating: true, canManage: false, canEdit: true }] }
    await client.refetchQueries({ queryKey: ['space', 'w'] })
    await beat('1')
    watch(client, ['project-board', 'q'], () => new Promise((resolve) => answers.push(resolve)))
    server.space = space()
    await beat('2')
    expect(answers).toHaveLength(2)
    answers[0]!('before the change')
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getQueryData(['project-board', 'q'])).toBeUndefined()
  })

  it('does not take a read of a lost Project that was on the wire for a current answer', async () => {
    const { client, server, beat } = await screens()
    let answer: (value: unknown) => void = () => undefined
    const key = ['project-pins', 'p'] as const
    watch(client, key, () => new Promise((resolve) => { answer = resolve }), 'held')
    void client.refetchQueries({ queryKey: key })
    server.space = { ...space(), projects: [] }
    await beat('2')
    answer('answered as before the change')
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })

  it('reads an open Ticket’s child list', async () => {
    const { client, beat } = await screens()
    const children = vi.fn(async () => [])
    watch(client, ['ticket-children', 't'], children, [])
    await beat('2')
    expect(children).toHaveBeenCalledTimes(1)
  })

  it('asks again only for what a catch-up failed to read and still shows, five heartbeats at most', async () => {
    const { client, reads, beat } = await screens()
    const failing = (status: number) => vi.fn(async () => { throw new ApiError(status, 'x', 'x') })
    // 500: an answer that will not mend by itself. What the server could not answer at all (503) is asked at every beat
    // whether or not it shows old rows (UI-2 O-14).
    const [held, empty, other, stale] = [failing(500), failing(503), failing(500), failing(503)]
    // Failed before any catch-up: no business of a heartbeat.
    watch(client, ['doc', 'earlier'], other, 'held')
    await client.refetchQueries({ queryKey: ['doc', 'earlier'] })
    watch(client, ['later', 'w'], held, 'held')
    watch(client, ['search', 'w'], empty)
    watch(client, ['tree', 'w'], stale, 'held')
    await client.refetchQueries({ queryKey: ['tree', 'w'] })
    await vi.advanceTimersByTimeAsync(0)
    stale.mockClear()
    other.mockClear()
    empty.mockClear()
    await beat('1')
    expect([held.mock.calls.length, empty.mock.calls.length, other.mock.calls.length]).toEqual([0, 1, 0])
    await beat('2')
    expect(held).toHaveBeenCalledTimes(1)
    for (const counted of [held, empty, other]) counted.mockClear()
    for (let count = 0; count < 8; count += 1) await beat('2')
    expect(held).toHaveBeenCalledTimes(5)
    // What has no answer to show, the server unavailable, is tried at every heartbeat until it loads (UI-1 O-9).
    expect(empty).toHaveBeenCalledTimes(8)
    expect(stale.mock.calls.length).toBeGreaterThanOrEqual(8)
    // The Doc was part of the catch-up and is read with the rest.
    expect(reads.favorites).toHaveBeenCalledTimes(1)
  })

  it('asks again for what the catch-up of a new connection failed to read', async () => {
    const { ws, reads, beat } = await screens()
    reads.favorites.mockRejectedValueOnce(new ApiError(503, 'x', 'x'))
    ws.say({ v: 1, type: 'user.ready', accessVersion: '2', heartbeatSec: 15 })
    await vi.advanceTimersByTimeAsync(0)
    expect(reads.favorites).toHaveBeenCalledTimes(1)
    await beat('2')
    expect(reads.favorites).toHaveBeenCalledTimes(2)
    await beat('2')
    expect(reads.favorites).toHaveBeenCalledTimes(2)
  })

  it('goes on to the next catch-up when a read of one never settles', async () => {
    const { reads, beat } = await screens()
    reads.favorites.mockImplementationOnce(() => new Promise<never[]>(() => undefined))
    await beat('2')
    await beat('3')
    expect(reads.favorites).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reads.favorites).toHaveBeenCalledTimes(2)
  })

  it('reads the Board when another read brings the Space the catch-up failed to read', async () => {
    const { ws, reads, server, beat } = await screens()
    await beat('1')
    server.space = space({ canEdit: false })
    reads.space.mockRejectedValueOnce(new ApiError(503, 'x', 'x'))
    await beat('2')
    ws.say({ v: 1, type: 'space.changed' })
    await vi.advanceTimersByTimeAsync(0)
    await beat('2')
    expect(reads.board).toHaveBeenCalledTimes(1)
  })

  it('still asks for a list a catch-up failed to read after a reconnect with the same version', async () => {
    const { reads, beat, reconnect } = await screens()
    reads.favorites.mockRejectedValueOnce(new ApiError(503, 'x', 'x'))
    await beat('2')
    await reconnect('2')
    await beat('2')
    expect(reads.favorites).toHaveBeenCalledTimes(2)
  })

  it('still compares the Board after a reconnect when the Space of the catch-up failed', async () => {
    const { reads, server, beat, reconnect } = await screens()
    await beat('1')
    server.space = space({ canEdit: false })
    reads.space.mockRejectedValueOnce(new ApiError(503, 'x', 'x'))
    await beat('2')
    await reconnect('2')
    await beat('2')
    expect(reads.board).toHaveBeenCalledTimes(1)
  })

  it('compares with the Space of the last comparison while the version keeps moving', async () => {
    const { reads, server, beat } = await screens()
    await beat('1')
    server.space = space({}, ['c1', 'private'])
    await beat('2')
    server.space = space()
    await beat('3')
    expect(reads.board).toHaveBeenCalledTimes(2)
  })

  it('does not compare with the Space from before the tab was hidden', async () => {
    const { reads, server, beat } = await screens()
    vi.spyOn(api, 'getConversationCounts').mockResolvedValue({ counts: [] } as never)
    await beat('1')
    visibility = 'hidden'
    focusManager.setFocused(false)
    server.space = space({}, ['c1', 'private'])
    await beat('2')
    visibility = 'visible'
    focusManager.setFocused(true)
    await vi.advanceTimersByTimeAsync(0)
    server.space = space()
    await beat('3')
    focusManager.setFocused(undefined)
    expect(reads.board).toHaveBeenCalledTimes(2)
  })

  it('reads a Board that failed again when the version moves and the Space stays', async () => {
    const { reads, server, beat } = await screens()
    await beat('1')
    server.space = space({ canEdit: false })
    reads.board.mockRejectedValueOnce(new ApiError(503, 'x', 'x'))
    await beat('2')
    await beat('3')
    expect(reads.board).toHaveBeenCalledTimes(2)
  })

  it.each(['a heartbeat', 'a new connection'])('asks again for a list whose read failed after the limit of the catch-up of %s', async (from) => {
    const { reads, beat, reconnect } = await screens()
    let fail: (error: Error) => void = () => undefined
    reads.favorites.mockImplementationOnce(() => new Promise<never[]>((_resolve, reject) => { fail = reject }))
    if (from === 'a heartbeat') await beat('2')
    else await reconnect('2')
    // Past the limit of a run; the heartbeats go on, or the socket would be taken for dead.
    for (let count = 0; count < 13; count += 1) await beat('2')
    fail(new ApiError(504, 'x', 'x'))
    await vi.advanceTimersByTimeAsync(0)
    await beat('2')
    expect(reads.favorites).toHaveBeenCalledTimes(2)
  })

  it('stops counting answers as current past the silence limit, also when timers come late', async () => {
    const { beat } = await screens()
    await beat('1')
    expect(currentFor(1)()).toBe(1)
    // The clock moves, no timer runs: a hidden tab, or a machine that slept.
    vi.setSystemTime(Date.now() + 36_000)
    expect(currentFor(1)()).toBe(0)
  })
})

describe('work.changed and docs.changed (PFI-276)', () => {
  const lists = [
    { frame: 'work.changed', keys: [['scope-dataset', 'w1', { kind: 'WORKSPACE' }, 'ASSIGNED', []], ['home-work', 'w1']] },
    { frame: 'docs.changed', keys: [['doc-tree', 'w1', 'all'], ['doc-tree', 'w1', 'p1']] },
  ]

  /** Reads on screen that end only when the test says so. */
  function screens(client: QueryClient, keys: readonly (readonly unknown[])[]) {
    return keys.map((queryKey) => {
      const reads: (() => void)[] = []
      const observer = new QueryObserver(client, { queryKey, staleTime: Infinity, queryFn: () => new Promise<number>((resolve) => reads.push(() => resolve(reads.length))) })
      return { reads, stop: observer.subscribe(() => {}) }
    })
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

  it.each(lists)('$frame reads its lists with one read in flight and one waiting, however many frames come', async ({ frame, keys }) => {
    const { client, socket } = open()
    const live = await socket()
    const shown = screens(client, keys)
    // The first read of each is on its way: it may have been answered before the change.
    for (let n = 0; n < 100; n += 1) live.say({ v: 1, type: frame, workspaceId: 'w1' })
    for (const screen of shown) expect(screen.reads).toHaveLength(1)
    for (const screen of shown) screen.reads[0]!()
    await waitFor(() => { for (const screen of shown) expect(screen.reads).toHaveLength(2) })
    for (const screen of shown) screen.reads[1]!()
    await settled()
    for (const screen of shown) expect(screen.reads).toHaveLength(2)
    for (const screen of shown) screen.stop()
  })

  it.each(lists)('$frame leaves the lists of another Workspace alone', async ({ frame, keys }) => {
    const { client, socket } = open((c) => { for (const key of keys) c.setQueryData(key, []) })
    ;(await socket()).say({ v: 1, type: frame, workspaceId: 'w2' })
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(false)
  })

  it('only marks a list in a hidden tab', async () => {
    const { client, socket } = open()
    const live = await socket()
    const [screen] = screens(client, [['home-work', 'w1']])
    screen!.reads[0]!()
    await settled()
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    live.say({ v: 1, type: 'work.changed', workspaceId: 'w1' })
    hidden.mockRestore()
    expect(screen!.reads).toHaveLength(1)
    expect(client.getQueryState(['home-work', 'w1'])?.isInvalidated).toBe(true)
    screen!.stop()
  })

  it('reads the work lists and the Doc tree again on space.changed', async () => {
    const keys = [['scope-dataset', 'w1'], ['home-work', 'w1'], ['doc-tree', 'w1', 'all']]
    const { client, socket } = open((c) => { for (const key of keys) c.setQueryData(key, []) })
    ;(await socket()).say({ v: 1, type: 'space.changed' })
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true)
  })
})
