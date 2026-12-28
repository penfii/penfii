import { QueryClient, QueryObserver, type QueryKey, type QueryObserverOptions } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queries } from './data/queries'

// A read that a second invalidation supersedes finishes on the wire: the browser reports an aborted request as a failed one
// (Firefox NS_BINDING_ABORTED, WebKit "Load request cancelled"), and the Space, the favorites and the list saved for later are
// marked old by several things in the same moment (the user socket's catch-up, a Project's change batch, a place's own command).
describe('a read of the Space, the favorites or the list saved for later that is read again', () => {
  const signals: Array<AbortSignal | undefined> = []
  const answers: Array<(response: Response) => void> = []

  beforeEach(() => {
    signals.length = 0
    answers.length = 0
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined)
      return new Promise<Response>((resolve) => answers.push(resolve))
    }))
  })
  afterEach(() => vi.unstubAllGlobals())

  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })

  const cases: Array<[string, () => QueryObserverOptions<unknown, Error, unknown, unknown, QueryKey>, unknown]> = [
    ['the Space', () => queries.space('w1') as never, { projects: [], channels: [], teams: [], dms: [] }],
    ['the favorites', () => queries.favorites('w1') as never, []],
    ['the list saved for later', () => queries.later('w1', 'ACTIVE') as never, []],
  ]

  it.each(cases)('does not abort the first read of %s', async (_name, options, answer) => {
    const client = new QueryClient()
    // A read with an answer already held is the one a second invalidation supersedes (the first read of a query is shared).
    client.setQueryData(options().queryKey, answer)
    const stop = new QueryObserver(client, options()).subscribe(() => undefined)
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    // The second invalidation of the same moment starts the next read and gives up the first.
    void client.invalidateQueries({ queryKey: options().queryKey })
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    expect(signals[0]?.aborted, 'the first read is still on the wire').toBe(false)
    for (const resolve of answers) resolve(json(answer))
    stop()
  })
})
