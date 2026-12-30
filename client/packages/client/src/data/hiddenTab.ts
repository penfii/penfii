import type { Query, QueryClient, QueryKey } from '@tanstack/react-query'
import { invalidateNoted } from './ownWrites'

/**
 * What a change notice does in a tab nobody looks at (PFI-325): the query is marked out of date and not read. Once the tab
 * is seen again, what is marked and on screen is read once.
 */

type Skip = (query: Query) => boolean

const waiting = new WeakMap<QueryClient, Map<string, QueryKey>>()
/** Queries whose read on the wire is older than a notice: they are marked once more when it has ended. */
const outrun = new WeakSet<Query>()

/**
 * An answer that was asked for before the notice takes the mark off when it arrives. So the query is marked again then, and
 * read if the tab is seen by that time. A read that brought nothing (cancelled by a card move, failed) is only marked: who
 * cancelled it reads when they are done.
 */
function markAfterRead(query: Query): void {
  if (outrun.has(query)) return
  outrun.add(query)
  const before = query.state.dataUpdateCount
  const ended = () => {
    outrun.delete(query)
    query.invalidate()
    if (query.state.dataUpdateCount !== before && !tabHidden() && query.isActive()) void query.fetch().catch(() => undefined)
  }
  // The request already sent: `fetch` hands its promise out and starts no other.
  void query.fetch().then(ended, ended)
}

export function tabHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

function readWaiting(queryClient: QueryClient): void {
  const keys = waiting.get(queryClient)
  if (!keys) return
  waiting.delete(queryClient)
  // A read that is already under way answers for the others that ask for the same query.
  for (const queryKey of keys.values()) void queryClient.refetchQueries({ queryKey, type: 'active', predicate: (query) => query.state.isInvalidated }, { cancelRefetch: false })
}

function wait(queryClient: QueryClient, queryKey: QueryKey): void {
  let keys = waiting.get(queryClient)
  if (!keys) {
    keys = new Map()
    waiting.set(queryClient, keys)
    const seen = () => {
      if (tabHidden()) return
      document.removeEventListener('visibilitychange', seen)
      readWaiting(queryClient)
    }
    document.addEventListener('visibilitychange', seen)
  }
  keys.set(JSON.stringify(queryKey), queryKey)
}

/**
 * The invalidation of a change notice. A query with no answer yet is read all the same: it is not on screen with anything
 * old, and its first read may have left before the change.
 */
export function invalidateOnNotice(queryClient: QueryClient, queryKey: QueryKey, options: { skip?: Skip; only?: Skip; keepFirstReads?: boolean } = {}): Promise<unknown> {
  if (!tabHidden()) return invalidateNoted(queryClient, queryKey, options)
  const held: Skip = (query) => query.state.data !== undefined && (!options.only || options.only(query))
  const empty: Skip = (query) => query.state.data === undefined && (!options.only || options.only(query))
  wait(queryClient, queryKey)
  for (const query of queryClient.getQueryCache().findAll({ queryKey, fetchStatus: 'fetching', predicate: (item) => held(item) && !options.skip?.(item) })) markAfterRead(query)
  return Promise.all([
    invalidateNoted(queryClient, queryKey, { skip: options.skip, only: held, refetchType: 'none' }),
    invalidateNoted(queryClient, queryKey, { ...options, only: empty }),
  ])
}
