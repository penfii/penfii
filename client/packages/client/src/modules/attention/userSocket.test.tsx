import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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
  ]
  it.each(LISTS)('reads %s on the first ready so a role or Team change during initial reads is caught up', async (_name, key) => {
    const { client, socket } = open((c) => c.setQueryData(key, []))
    const first = await socket()
    first.say({ v: 1, type: 'user.ready' })
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })
})
