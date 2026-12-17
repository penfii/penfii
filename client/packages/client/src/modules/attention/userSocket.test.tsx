import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../../queryKeys'
import { useUserSocket } from './useUserSocket'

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
    expect(client.getQueryState(['doc', 'd1'])?.isInvalidated).toBe(false)
  })

  it('counts the unread messages again on unread.changed, without the access re-check space.changed brings', async () => {
    const { spy, socket } = open()
    ;(await socket()).say({ v: 1, type: 'unread.changed' })
    expect(spy).toHaveBeenCalledWith({ queryKey: queryKeys.all.space })
    expect(spy).not.toHaveBeenCalledWith({ queryKey: queryKeys.all.inbox })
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
    const { client, socket } = open((c) => { for (const key of [...keys, ['doc', 'd1']]) c.setQueryData(key, []) })
    const invalidated = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    const first = await socket()
    first.say({ v: 1, type: 'user.ready' })
    for (const key of keys) expect(invalidated(key), 'after the first ready ' + JSON.stringify(key)).toBe(true)
    first.onclose?.({ code: 1006 })
    await waitFor(() => expect(FakeSocket.last).not.toBe(first), { timeout: 5000 })
    ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'user.ready' })
    for (const key of keys) expect(invalidated(key), 'after reconnect ' + JSON.stringify(key)).toBe(true)
    expect(invalidated(['doc', 'd1']), 'an open page has its own socket').toBe(false)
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
})
