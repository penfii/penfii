import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentFor, setNoticesUp } from '../../app/freshness'
import { queryKeys } from '../../queryKeys'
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

function open(seed?: (client: QueryClient) => void) {
  const client = new QueryClient()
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
afterEach(() => {
  cleanup()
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
      c.setQueryData(['space', 'w1'], { projects: [{ id: 'kept', participating: true }] })
      c.setQueryData(['me'], { id: 'u1', email: 'a@b.c', displayName: 'A', accessVersion: 'v1' })
    })
    const watch = (queryKey: readonly unknown[], queryFn: () => Promise<unknown>) => new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity, retry: false }).subscribe(() => undefined)
    const stops = [
      ...keys.map((key, index) => watch(key, reads[index]!)),
      watch(['project-pins', 'lost'], lost),
      watch(['channel-lifecycle', 'c1'], unavailable),
      watch(['space', 'w1'], async () => ({ projects: [{ id: 'kept', participating: true }] })),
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
    const space = (participating: boolean) => ({ projects: [{ id: 'kept', participating: true }, { id: 'lost', participating }] })
    const setup = (held: ReturnType<typeof space> = space(true)) => {
      let answer!: (value: unknown) => void
      let fail!: (reason: unknown) => void
      const spaceFn = vi.fn(() => new Promise((resolve, reject) => { answer = resolve; fail = reject }))
      const kept = vi.fn(async () => [])
      const lost = vi.fn(async () => [])
      const everyone = vi.fn(async () => [])
      const { client, socket } = open((c) => {
        c.setQueryData(['space', 'w1'], held)
        for (const id of ['kept', 'lost', 'all']) c.setQueryData(['doc-tree', 'w1', id], [])
        c.setQueryData(['me'], { id: 'u1', email: 'a@b.c', displayName: 'A', accessVersion: 'v1' })
      })
      const watch = (queryKey: readonly unknown[], queryFn: () => Promise<unknown>) => new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity, retry: false }).subscribe(() => undefined)
      const stops = [
        watch(['space', 'w1'], spaceFn),
        watch(['doc-tree', 'w1', 'kept'], kept),
        watch(['doc-tree', 'w1', 'lost'], lost),
        watch(['doc-tree', 'w1', 'all'], everyone),
      ]
      return { client, socket, spaceFn, kept, lost, everyone, answer: (value: unknown) => answer(value), fail: (reason: unknown) => fail(reason), stop: () => stops.forEach((stop) => stop()) }
    }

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
      for (const [key, at] of reads) c.setQueryData(key, [], { updatedAt: at })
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
      for (const key of everything) expect(invalidated(client, key), JSON.stringify(key)).toBe(false)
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
        let resolve: (value: unknown[]) => void = () => undefined
        const promise = new Promise<unknown[]>((done) => { resolve = done })
        return { promise, resolve }
      }

      it('reads again an answer that was sent before /v1/me answered and arrived after it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(ME_AT - 100)
        const { client, socket } = open(seeded('v1'))
        const answer = deferred()
        const read = client.fetchQuery({ queryKey: SPACE, queryFn: () => answer.promise })
        vi.setSystemTime(ME_AT + 100)
        answer.resolve([])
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
        answer.resolve([])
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
        answers[1].resolve(['after'])
        answers[0].resolve(['before'])
        await waitFor(() => expect(client.getQueryData(SPACE)).toEqual(['after']))
        await Promise.resolve()
        expect(client.getQueryData(SPACE), 'the read sent before is not taken').toEqual(['after'])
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
        answer.resolve(['only'])
        await waitFor(() => expect(client.getQueryData(SPACE)).toEqual(['only']))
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
        finished.resolve([])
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

    it('after a reconnect with the same version reads the Inbox and the counts, not what depends on access', async () => {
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
      expect(invalidated(client, DOCS), 'access did not change').toBe(false)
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
