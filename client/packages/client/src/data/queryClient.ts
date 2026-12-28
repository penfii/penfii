import { QueryCache, QueryClient, type QueryKey } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import { trackFetchStarts } from './accessCatchUp'
import { followFirstReads } from './firstReads'
import { invalidateNoted } from './ownWrites'
import { isAccessRefusal } from '../ui/accessRefusal'
import { currentFor, DEFAULT_STALE_MS } from './freshness'
import { watchNamedTitles } from './namedTitles'

/**
 * How long a failed read waits before its one retry: a read refused as too many (PFI-230) waits as long as the server says,
 * at most 30 seconds; any other waits as React Query's own policy does.
 */
function retryDelay(failureCount: number, error: unknown): number {
  const asked = isApiError(error) && error.code === 'rate_limited' ? (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds : undefined
  return typeof asked === 'number' && asked > 0 ? Math.min(asked, 30) * 1000 : Math.min(1000 * 2 ** failureCount, 30_000)
}

/** For this long a query emptied by a refusal is not asked again only because another screen shows it. */
export const REFUSED_WAIT_MS = 5000

/**
 * The app's query client with its production policy (see `freshness.ts`); tests of that policy build their own with it.
 *
 * When the server refuses to read (`isAccessRefusal`), what was read before goes from the cache, whatever screen shows it;
 * the query stays in error until a read succeeds. A query with no data is then filled by reads only: a save answered
 * late, an optimistic change or its rollback is dropped and the query read instead. The same holds for any query that has
 * no data, and for a refused one that has since left the cache.
 */
export function createQueryClient(): QueryClient {
  /** Refused and not read successfully since, by query hash: whether data was taken away. */
  const refused = new Map<string, boolean>()
  const client = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (!isAccessRefusal(error)) return
        const holds = query.state.data !== undefined
        refused.set(query.queryHash, holds || refused.get(query.queryHash) === true)
        // Only the data: `dataUpdatedAt` still says when it was read, which decides the catch-up read after access returns.
        if (holds) query.setState({ data: undefined })
      },
      onSuccess: (_data, query) => { refused.delete(query.queryHash) },
    }),
    defaultOptions: {
      queries: {
        staleTime: currentFor(DEFAULT_STALE_MS),
        retry: (failureCount, error) => {
          if (isAccessRefusal(error)) return false
          if (isApiError(error) && (error.status === 401 || error.status === 404 || error.status === 409)) return false
          return failureCount < 1
        },
        retryDelay,
        // A query with no data is asked again whenever a screen mounts it. An error screen and a loading screen that take
        // turns on an emptied query would ask without end, so it waits; focus, invalidation and "try again" still read.
        retryOnMount: (query) => !(refused.get(query.queryHash) === true && query.state.data === undefined && Date.now() - query.state.errorUpdatedAt < REFUSED_WAIT_MS),
      },
      // Never queued: offline a write is refused at once (see offlineWrites), not held and sent on reconnect.
      mutations: { retry: false, networkMode: 'always' },
    },
  })
  // When each read starts is noted from the first one (PFI-137: an answer is compared with the access version by when it was sent).
  trackFetchStarts(client.getQueryCache())
  watchNamedTitles(client)
  followFirstReads(client)
  const write = client.setQueryData.bind(client)
  client.setQueryData = ((key: QueryKey, updater: never, options?: never) => {
    const { queryHash } = client.defaultQueryOptions({ queryKey: key })
    const query = client.getQueryCache().get(queryHash)
    if (query ? query.state.data !== undefined : !refused.has(queryHash)) return write(key, updater, options)
    // What was not written is read instead (also a first read still on the wire, which may be older than the write).
    if (query) void invalidateNoted(client, key, { only: (other) => other.queryHash === queryHash })
    return undefined
  }) as QueryClient['setQueryData']
  const clear = client.clear.bind(client)
  // The session is over: what was refused to that person says nothing about the next.
  client.clear = () => {
    refused.clear()
    clear()
  }
  return client
}

export const queryClient = createQueryClient()
