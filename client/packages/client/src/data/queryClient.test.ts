// @vitest-environment jsdom
import { InfiniteQueryObserver, QueryObserver, type QueryClient, type QueryObserverOptions } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { createQueryClient, REFUSED_WAIT_MS } from './queryClient'
import { invalidateNoted } from './ownWrites'

const refusal = (status = 403, code = 'forbidden') => new ApiError(status, code, code)
const key = ['doc', 'd1'] as const

/** A query on screen whose requests stay on the wire until the test answers or refuses each. */
function held(client: QueryClient, options: Partial<QueryObserverOptions<string>> = {}) {
  const wire: Array<{ answer: (value: string) => void; fail: (error: unknown) => void }> = []
  const observer = new QueryObserver<string>(client, { queryKey: key, ...options, queryFn: () => new Promise<string>((answer, fail) => wire.push({ answer, fail })) })
  const seen: Array<string | undefined> = []
  const stop = observer.subscribe((result) => seen.push(result.data))
  return { wire, observer, seen, stop, shown: () => observer.getCurrentResult().data }
}
const flush = () => vi.advanceTimersByTimeAsync(0)

/** Reads 'secret', then reads again with the next request left to the test. */
async function loaded(client: QueryClient, options: Partial<QueryObserverOptions<string>> = {}) {
  const query = held(client, options)
  query.wire[0]!.answer('secret')
  await flush()
  return query
}
async function refuse(client: QueryClient, query: ReturnType<typeof held>, error: unknown = refusal()) {
  void client.refetchQueries({ queryKey: key })
  query.wire.at(-1)!.fail(error)
  // A failure that is retried gets its second request after a second.
  await vi.advanceTimersByTimeAsync(1100)
}

describe('what was read goes when the server refuses to read it again', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it.each([[403, 'forbidden'], [404, 'not_found']])('empties the query on %i %s, keeps the error, and asks once', async (status, code) => {
    const client = createQueryClient()
    const query = await loaded(client)
    const readAt = client.getQueryState(key)!.dataUpdatedAt
    await refuse(client, query, refusal(status, code))
    expect(query.shown()).toBeUndefined()
    expect(client.getQueryData(key)).toBeUndefined()
    expect(client.getQueryState(key)).toMatchObject({ status: 'error', dataUpdatedAt: readAt })
    expect(query.wire).toHaveLength(2)
    query.stop()
  })

  it.each([
    ['a server error', new ApiError(500, 'internal', 'x')],
    ['a lost connection', new TypeError('Failed to fetch')],
    ['a conflict', new ApiError(409, 'version_conflict', 'x')],
    ['too many requests', new ApiError(429, 'rate_limited', 'x')],
    ['a request to sign in again', refusal(403, 'reauth_required')],
    ['a 403 that is not the server\'s', refusal(403, 'error')],
    ['a 404 that is not the server\'s', refusal(404, 'error')],
  ])('keeps what it has on %s', async (_name, error) => {
    const client = createQueryClient()
    const query = await loaded(client)
    await refuse(client, query, error)
    // The second try of a failure that is retried.
    query.wire.at(-1)!.fail(error)
    await flush()
    expect(query.shown()).toBe('secret')
    query.stop()
  })

  it('empties every page of a list', async () => {
    const client = createQueryClient()
    let allowed = true
    const observer = new InfiniteQueryObserver(client, {
      queryKey: ['members'], initialPageParam: 0,
      queryFn: ({ pageParam }) => (allowed ? Promise.resolve([pageParam]) : Promise.reject(refusal())),
      getNextPageParam: (_last, pages) => pages.length,
    })
    const stop = observer.subscribe(() => undefined)
    await flush()
    await observer.fetchNextPage()
    allowed = false
    await client.refetchQueries({ queryKey: ['members'] })
    expect(observer.getCurrentResult().data).toBeUndefined()
    stop()
  })

  it('takes no answer of a request sent before the one that was refused', async () => {
    const client = createQueryClient()
    const query = await loaded(client)
    void client.refetchQueries({ queryKey: key })
    await refuse(client, query)
    query.wire[1]!.answer('secret, sent earlier')
    await flush()
    expect(query.shown()).toBeUndefined()
    expect(client.getQueryData(key)).toBeUndefined()
    query.stop()
  })

  it('shows what is read once access is back, and takes writes again', async () => {
    const client = createQueryClient()
    const query = await loaded(client)
    await refuse(client, query)
    void client.refetchQueries({ queryKey: key })
    query.wire.at(-1)!.answer('current')
    await flush()
    expect(query.shown()).toBe('current')
    client.setQueryData(key, 'saved')
    await flush()
    expect(query.shown()).toBe('saved')
    query.stop()
  })

  describe('and nothing but a read fills it', () => {
    const writes: Array<[string, (client: QueryClient) => void]> = [
      ['a save answered late', (client) => client.setQueryData(key, 'secret, saved')],
      ['a rollback of an optimistic change', (client) => client.setQueryData<string>(key, () => 'secret')],
      ['a write to many queries', (client) => client.setQueriesData({ queryKey: ['doc'] }, 'secret, saved')],
    ]

    it.each(writes)('after the refusal: %s', async (_name, write) => {
      const client = createQueryClient()
      const query = await loaded(client)
      await refuse(client, query)
      query.seen.length = 0
      write(client)
      await flush()
      expect(query.seen.filter((data) => data !== undefined)).toEqual([])
      expect(client.getQueryData(key)).toBeUndefined()
      query.stop()
    })

    it.each(writes)('while it is being read again: %s', async (_name, write) => {
      const client = createQueryClient()
      const query = await loaded(client)
      await refuse(client, query)
      void client.refetchQueries({ queryKey: key })
      write(client)
      expect(client.getQueryData(key)).toBeUndefined()
      // Read once more: what was on the wire may be older than the write.
      query.wire.at(-1)!.answer('current')
      await flush()
      expect(query.shown()).toBe('current')
      query.stop()
    })

    it.each(writes)('after it has left the cache: %s', async (_name, write) => {
      const client = createQueryClient()
      const query = await loaded(client, { gcTime: 1000 })
      await refuse(client, query)
      query.stop()
      await vi.advanceTimersByTimeAsync(2000)
      expect(client.getQueryCache().find({ queryKey: key })).toBeUndefined()
      write(client)
      expect(client.getQueryData(key)).toBeUndefined()
    })

    it('reads what a save answered during the first read would have written', async () => {
      const client = createQueryClient()
      const query = held(client)
      client.setQueryData(key, 'saved')
      expect(query.wire).toHaveLength(2)
      query.wire[0]!.answer('before the save')
      query.wire[1]!.answer('saved')
      await flush()
      expect(query.shown()).toBe('saved')
      query.stop()
    })

    it('forgets the refusals when the session ends', async () => {
      const client = createQueryClient()
      const query = await loaded(client)
      await refuse(client, query)
      query.stop()
      client.clear()
      client.setQueryData(key, 'of the next person')
      expect(client.getQueryData(key)).toBe('of the next person')
    })
  })

  it('does not ask again for every screen that mounts an emptied query, for a while', async () => {
    const client = createQueryClient()
    const query = await loaded(client)
    await refuse(client, query)
    const asked = query.wire.length
    for (let screen = 0; screen < 5; screen += 1) held(client).stop()
    await vi.advanceTimersByTimeAsync(REFUSED_WAIT_MS - 1200)
    const early = held(client)
    expect([query.wire.length, early.wire.length]).toEqual([asked, 0])
    early.stop()
    await vi.advanceTimersByTimeAsync(200)
    const later = held(client)
    expect(later.wire).toHaveLength(1)
    later.stop()
    query.stop()
  })
})

describe('a change told while the first read of a query is on its way', () => {
  let client: QueryClient
  beforeEach(() => { vi.useFakeTimers(); client = createQueryClient() })
  afterEach(() => { client.clear(); vi.useRealTimers() })

  /** A first read held on the wire, with the signal of each request. */
  function first(options: Partial<QueryObserverOptions<string>> = {}) {
    const wire: Array<{ answer: (value: string) => void; fail: (error: unknown) => void; signal: AbortSignal }> = []
    const observer = new QueryObserver<string>(client, {
      queryKey: key, retry: false, ...options,
      queryFn: ({ signal }) => new Promise<string>((answer, fail) => wire.push({ answer, fail, signal })),
    })
    const stop = observer.subscribe(() => undefined)
    return { wire, stop, shown: () => client.getQueryData<string>(key) }
  }

  it('lets that read finish and reads once more; the caller waits for the second answer', async () => {
    const query = first()
    let done = false
    void client.invalidateQueries({ queryKey: key }).then(() => { done = true })
    expect(query.wire).toHaveLength(1)
    query.wire[0]!.answer('before the change')
    await flush()
    expect(query.wire[0]!.signal.aborted).toBe(false)
    expect(query.wire).toHaveLength(2)
    expect(done).toBe(false)
    query.wire[1]!.answer('after the change')
    await flush()
    expect(query.shown()).toBe('after the change')
    expect(done).toBe(true)
  })

  it('reads once more for any number of changes told meanwhile', async () => {
    const query = first()
    void client.invalidateQueries({ queryKey: key })
    void client.invalidateQueries({ queryKey: key })
    void client.invalidateQueries()
    query.wire[0]!.answer('before')
    await flush()
    query.wire[1]!.answer('after')
    await flush()
    expect(query.wire).toHaveLength(2)
  })

  it('reads again after a first read that failed', async () => {
    const query = first()
    void client.invalidateQueries({ queryKey: key })
    query.wire[0]!.fail(new Error('down'))
    await flush()
    query.wire[1]!.answer('after')
    await flush()
    expect(query.shown()).toBe('after')
  })

  it('leaves a query off screen marked out of date, without reading it', async () => {
    const query = first()
    query.stop()
    void client.invalidateQueries({ queryKey: key, refetchType: 'none' })
    query.wire[0]!.answer('before')
    await flush()
    expect(query.wire).toHaveLength(1)
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })

  it('reads for one caller although another only marks', async () => {
    const query = first()
    void client.invalidateQueries({ queryKey: key, refetchType: 'none' })
    void client.invalidateQueries({ queryKey: key })
    query.wire[0]!.answer('before')
    await flush()
    expect(query.wire).toHaveLength(2)
  })

  /** A first read of a query nothing shows, held: it does not take the abort signal, so it stays on the wire. */
  function prefetched() {
    const wire: Array<(value: string) => void> = []
    void client.prefetchQuery({ queryKey: key, retry: false, queryFn: () => new Promise<string>((answer) => wire.push(answer)) })
    return wire
  }

  it('keeps a caller that only marks waiting for nothing', async () => {
    const query = first()
    let done = false
    void client.invalidateQueries({ queryKey: key, refetchType: 'none' }).then(() => { done = true })
    await flush()
    expect(done).toBe(true)
    query.stop()
  })

  it('keeps nobody waiting for a read of what nothing shows, and still reads it as it was', async () => {
    const wire = prefetched()
    let done = false
    void client.invalidateQueries({ queryKey: key }).then(() => { done = true })
    await flush()
    expect(done).toBe(true)
    wire[0]!('before')
    await flush()
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    expect(wire).toHaveLength(1)
  })

  it('does not narrow a read of everything that a later caller of the same change asks for', async () => {
    const wire = prefetched()
    void client.invalidateQueries({ queryKey: key, refetchType: 'all' })
    void client.invalidateQueries({ queryKey: key })
    wire[0]!('before')
    await flush()
    expect(wire).toHaveLength(2)
  })

  it('adds nothing when the caller has sent a new request itself', async () => {
    const query = first()
    void invalidateNoted(client, key)
    expect(query.wire).toHaveLength(2)
    query.wire[0]!.answer('before')
    query.wire[1]!.answer('after')
    await flush()
    expect(query.wire).toHaveLength(2)
    expect(query.shown()).toBe('after')
  })

  it('adds nothing when a later change restarted the read an earlier one waited for', async () => {
    const query = first()
    void client.invalidateQueries({ queryKey: key })
    void invalidateNoted(client, key)
    query.wire[0]!.answer('before')
    query.wire[1]!.answer('after')
    await flush()
    expect(query.wire).toHaveLength(2)
  })
})
