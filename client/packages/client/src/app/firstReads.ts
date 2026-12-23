import type { Query, QueryClient } from '@tanstack/react-query'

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
