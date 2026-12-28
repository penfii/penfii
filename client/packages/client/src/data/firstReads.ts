import type { Query, QueryClient, QueryFilters } from '@tanstack/react-query'

/**
 * Drops the first reads still on the wire among the queries `which` picks, so that the read that follows asks anew. An
 * invalidation of a query with no answer yet only waits for the request already sent and takes what it brings, though
 * that request may have left before the change that caused the invalidation. The caller invalidates the same queries
 * right away; whoever waited for a dropped request gets the new answer.
 */
export function restartFirstReads(client: QueryClient, which: (query: Query) => boolean): void {
  void client.cancelQueries(
    { predicate: (query) => query.state.data === undefined && query.state.fetchStatus === 'fetching' && which(query) },
    { revert: false, silent: true },
  )
}

type RefetchType = 'active' | 'inactive' | 'all' | 'none'

/**
 * Makes an invalidation reach a query whose first read is on its way (every new search, filter, sort or id is one). Left
 * alone, TanStack waits for the request already sent, which may have left before the change, takes its answer and clears
 * the mark. That read is let finish (cutting it off would be seen as a failed request) and the query is read once more, or
 * only marked out of date when nothing shows it. Changes told meanwhile share that one read, and none is added where the
 * caller has sent a new request itself. The returned promise resolves after the later read where the caller would have waited for a read.
 */
export function followFirstReads(client: QueryClient): void {
  /** The queries that are to be read again, by hash, with the run that does it. */
  const pending = new Map<string, { sent: Promise<unknown> | undefined; type: RefetchType; done: Promise<void> }>()
  const invalidate = client.invalidateQueries.bind(client)
  client.invalidateQueries = ((filters?: QueryFilters & { refetchType?: RefetchType }, options?: Parameters<QueryClient['invalidateQueries']>[1]) => {
    const waited = client.getQueryCache()
      .findAll(filters)
      .filter((query) => query.state.data === undefined && query.state.fetchStatus === 'fetching')
      .map((query) => ({ query, sent: query.promise }))
    const asked = invalidate(filters, options)
    const again = waited.flatMap(({ query, sent }) => {
      const { queryHash } = query
      // A new request left with this invalidation (or with the caller's restart before it): it is after the change.
      if (query.promise !== sent) {
        pending.delete(queryHash)
        return []
      }
      const type = filters?.refetchType ?? 'active'
      // The caller waits for the later read only where it would have waited for one: a read of what nothing shows may
      // never be answered, and a caller that only marks never waits.
      const awaited = type !== 'none' && (type !== 'active' || query.isActive())
      const running = pending.get(queryHash)
      if (running && running.sent === sent) {
        // A caller that only marks does not take the read from another, and a wider one is not narrowed.
        if (type !== 'none' && running.type !== 'all') running.type = type
        return awaited ? [running.done] : []
      }
      const run = { sent, type, done: Promise.resolve() }
      pending.set(queryHash, run)
      run.done = Promise.allSettled([sent]).then(async () => {
        // Dropped: a later invalidation sent a new request, or the query left the cache.
        if (pending.get(queryHash) !== run) return
        pending.delete(queryHash)
        if (client.getQueryCache().get(queryHash) !== query) return
        await invalidate({ queryKey: query.queryKey, exact: true, refetchType: run.type }, options)
      })
      return awaited ? [run.done] : []
    })
    return again.length === 0 ? asked : Promise.all([asked, ...again]).then(() => undefined)
  }) as QueryClient['invalidateQueries']
}
