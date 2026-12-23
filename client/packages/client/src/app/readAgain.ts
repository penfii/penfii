import type { QueryClient, QueryKey } from '@tanstack/react-query'
import { invalidateNoted } from '../modules/work/ownWrites'

/**
 * Reads the key again, for data that may have been answered before what the caller knows of. An invalidation only waits
 * for a first read with no answer yet and takes what it brings, so such a read is let finish (cutting its request off
 * would be seen as a failed one) and the key is read again after it.
 */
export async function readAgain(queryClient: QueryClient, queryKey: QueryKey): Promise<void> {
  const first = queryClient.getQueryCache().findAll({ queryKey, fetchStatus: 'fetching' }).filter((query) => query.state.data === undefined)
  // A first read that fails is read again like any other.
  if (first.length > 0) await Promise.allSettled(first.map((query) => query.fetch()))
  await invalidateNoted(queryClient, queryKey)
}
