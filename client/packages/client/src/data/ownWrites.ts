import { partialMatchKey, type Query, type QueryClient } from '@tanstack/react-query'
import { setWriteObserver } from '@penfii/api-client'
import { restartFirstReads } from './firstReads'
import { queryKeys } from './queryKeys'

/**
 * This tab's own writes and the Project socket's echo of them.
 *
 * A screen that changes something reads what it shows again once the answer is in (`refreshOwn`). The Project socket
 * announces the same change a moment later; reading again on that frame too would cancel the reads already on the wire
 * (a second invalidation of a query that is being read cancels it and starts it over) and read everything twice.
 *
 * So every write this tab sends carries a random mark (`X-Penfii-Write-Id`, set by the API client), and the server puts
 * it on the frames of the change that write caused (`writeId`), only on those it sends to this session's sockets: a
 * mark that another person copied and sent with their own write never comes back here. Only this tab knows its marks. For a frame of its own
 * write, a query that this tab started reading again after the write was answered already holds the change: that query
 * is left alone. Every other query of the frame is read again as before, and a frame of anybody else's write, or one
 * without a mark, is handled exactly as it always was. "Started reading after the answer" is known per query: every
 * read that the refresh helpers start (`invalidateNoted`: a screen's own refresh or a frame's) notes its query and the
 * moment, so a read caused by another frame after the answer counts as well. Nothing here waits for time to pass:
 *  - a frame that comes before the answer is held until the write is answered and the screen's own read has started;
 *  - a write that got no answer (network error, abort, timeout, 5xx): the server may still commit it after this tab has
 *    read, so its frames are handled at once like anybody else's. Only a read that the screen itself started (`refreshOwn`)
 *    and that is on the wire at that moment is not cut off: that query is read once more when it has ended, however it ended;
 *  - while a screen runs a command of several writes (`afterOwnWrite`), frames of this tab's writes are held until its
 *    read has started.
 */

type Key = readonly unknown[]

/** A clock of events in this tab: a write answered, a read started by `invalidateNoted`. */
let tick = 0
/** Writes by mark: `null` while unanswered, then the tick of the answer, or `lost` when none came. The oldest are forgotten. */
const writes = new Map<string, number | null | 'lost'>()
const WRITES_REMEMBERED = 500
/** When the read of each query (by its hash) was last started by `invalidateNoted`. The oldest are forgotten (a
 * forgotten one only means that query is read once more). */
const started = new Map<string, number>()
const STARTED_REMEMBERED = 2000
/** Frames of this tab's writes that wait for a write's answer or for a running command. */
let held: Array<{ writeIds: string[]; run: Run; again: Again }> = []
/** Commands of several writes now running (`afterOwnWrite`). */
let running = 0
/** The read that `refreshOwn` last started of a query. */
const ownReads = new WeakMap<Query, Promise<unknown>>()
/** The read of `refreshOwn` that a query is read once more after. */
const followed = new WeakMap<Query, Promise<unknown>>()
/** Set while the frame of a write without an answer is handled: how a query it left alone is read once more. */
let sparing: Again | null = null

type Skip = (query: Query) => boolean
type Run = (skip: Skip) => void
type Again = (query: Query) => void

export function noteWriteSent(writeId: string): void {
  writes.delete(writeId)
  writes.set(writeId, null)
  while (writes.size > WRITES_REMEMBERED) {
    const oldest = writes.keys().next().value
    if (oldest === undefined) break
    writes.delete(oldest)
  }
}

/**
 * The write was answered (a refusal too), or not (`answered: false`), in which case nobody knows its outcome. The screen that
 * made it reads again in the same moment (in the code right after its `await`), so the frames held for it are looked at
 * once that has run: in a task of their own, after the current one.
 */
export function noteWriteSettled(writeId: string, answered = true): void {
  if (!writes.has(writeId)) return
  writes.set(writeId, answered ? ++tick : 'lost')
  if (held.some((frame) => frame.writeIds.includes(writeId))) setTimeout(release, 0)
}

function note(query: Query, at: number): void {
  started.delete(query.queryHash)
  started.set(query.queryHash, at)
  while (started.size > STARTED_REMEMBERED) {
    const oldest = started.keys().next().value
    if (oldest === undefined) break
    started.delete(oldest)
  }
}

/**
 * A read on the wire that no screen watches (a prefetch, or a screen left while loading) is neither dropped nor read again
 * here, and its success would take the "out of date" mark off an answer that may have left before the change. It is not
 * noted as read, and is marked again once it is answered.
 */
function staleOnceAnswered(query: Query): void {
  const mark = () => query.invalidate()
  // The request already sent: `fetch` hands its promise out and starts no other.
  void query.fetch().then(mark, mark)
}

/** The queries whose read started after every one of these writes was answered: such a read holds their changes. */
function skipFor(writeIds: readonly string[]): Skip {
  const answers = writeIds.map((writeId) => writes.get(writeId)).filter((answered) => typeof answered === 'number')
  if (answers.length < writeIds.length) return () => false
  const latest = Math.max(...answers)
  // A read that failed holds nothing new: that query is read again like any other.
  return (query) => query.state.status !== 'error' && (started.get(query.queryHash) ?? 0) > latest
}

const pending = (writeIds: readonly string[]) => writeIds.some((writeId) => writes.get(writeId) === null)
const lost = (writeIds: readonly string[]) => writeIds.some((writeId) => writes.get(writeId) === 'lost')

function handle(writeIds: readonly string[], run: Run, again: Again): void {
  sparing = lost(writeIds) ? again : null
  try {
    run(skipFor(writeIds))
  } finally {
    sparing = null
  }
}

/** Leaves a query alone whose own read is on the wire, and has it read once more when that read has ended (also failed or dropped). */
function spare(query: Query, again: Again): boolean {
  const sent = query.promise
  if (!sent || query.state.fetchStatus !== 'fetching' || !query.isActive() || ownReads.get(query) !== sent) return false
  if (followed.get(query) !== sent) {
    followed.set(query, sent)
    void Promise.allSettled([sent]).then(() => {
      // A read on the wire now was sent after the frame and holds the change (a query has no promise when its read has ended).
      if (query.promise === undefined || query.promise === sent) again(query)
    })
  }
  return true
}

function release(): void {
  if (running > 0) return
  const waiting = held
  held = []
  for (const frame of waiting) {
    if (pending(frame.writeIds)) held.push(frame)
    else handle(frame.writeIds, frame.run, frame.again)
  }
}

/**
 * A frame (or a batch of frames) names the writes that caused it. If this tab made every one of them, `run` is called
 * (now, or once they are answered and the screen has read again) with what to leave alone, and the answer is `true`.
 * Otherwise the answer is `false` and the caller handles the frame as it always did. `again` reads one query once more: one
 * that the frame of a write without an answer left alone, as the screen's own read of it was on the wire.
 */
export function ownEcho(marks: unknown, run: Run, again: Again): boolean {
  const writeIds = Array.isArray(marks) ? marks : [marks]
  if (writeIds.length === 0 || !writeIds.every((writeId): writeId is string => typeof writeId === 'string' && writes.has(writeId))) return false
  if (!lost(writeIds) && (running > 0 || pending(writeIds))) held.push({ writeIds, run, again })
  else handle(writeIds, run, again)
  return true
}

/**
 * Invalidates the queries under `queryKey` (less those `skip` names or `only` refuses) and notes, for each whose read
 * starts now, that it did. A first read still on the wire is asked anew first (restartFirstReads), so that what is noted
 * is really a request sent now; with `keepFirstReads` it is let finish and the client reads once more. `refetchType: 'none'` marks them stale without reading, which is neither.
 */
export function invalidateNoted(queryClient: QueryClient, queryKey: Key, options: { skip?: Skip; only?: Skip; refetchType?: 'none'; keepFirstReads?: boolean } = {}): Promise<unknown> {
  const at = ++tick
  const { skip, only, refetchType, keepFirstReads } = options
  // The filter is applied twice (to mark stale, then to read): each query is decided once, before it is noted.
  const decided = new Map<Query, boolean>()
  const later = refetchType === 'none' ? null : sparing
  const wanted = (query: Query) => !skip?.(query) && (!only || only(query)) && !(later && spare(query, later))
  // Only the queries on screen are read again below; a dropped read of another one would never be answered.
  if (refetchType !== 'none' && !keepFirstReads) restartFirstReads(queryClient, (query) => partialMatchKey(query.queryKey, queryKey) && query.isActive() && wanted(query))
  return queryClient.invalidateQueries({
    queryKey,
    refetchType,
    predicate: (query) => {
      let chosen = decided.get(query)
      if (chosen === undefined) {
        chosen = wanted(query)
        decided.set(query, chosen)
        if (chosen && refetchType !== 'none') {
          if (!query.isActive() && query.state.fetchStatus === 'fetching') staleOnceAnswered(query)
          else note(query, at)
        }
      }
      return chosen
    },
  })
}

/** These queries now hold what the server answered (the caller put the answer into them): as good as read now. */
export function markOwnRefresh(queryClient: QueryClient, keys: readonly Key[]): void {
  const at = ++tick
  for (const queryKey of keys) for (const query of queryClient.getQueryCache().findAll({ queryKey })) note(query, at)
}

/** Reads these queries again after a write of this tab: a frame of that write leaves them alone. */
export function refreshOwn(queryClient: QueryClient, keys: readonly Key[]): Promise<unknown> {
  const read = Promise.all(keys.map((queryKey) => invalidateNoted(queryClient, queryKey)))
  for (const queryKey of keys) {
    for (const query of queryClient.getQueryCache().findAll({ queryKey, type: 'active', fetchStatus: 'fetching' })) if (query.promise) ownReads.set(query, query.promise)
  }
  return read
}

/**
 * Frames of this tab's writes wait until the returned function is called: call it right after the command's reads have
 * started. For a command that must not wait for those reads; the others use `afterOwnWrite`.
 */
export function holdOwnEchoes(): () => void {
  running += 1
  return () => {
    running -= 1
    release()
  }
}

/**
 * Runs a command of this tab (one write or several) and then reads `keys` again, also when it failed. Frames of this
 * tab's writes wait until that read has started.
 */
export async function afterOwnWrite<T>(queryClient: QueryClient, keys: readonly Key[], action: () => Promise<T>): Promise<T> {
  const done = holdOwnEchoes()
  try {
    return await action()
  } finally {
    const read = refreshOwn(queryClient, keys)
    done()
    await read
  }
}

/**
 * Marks every write this page sends, from now on. An answered write (also a failed one) also marks every query that no
 * screen is showing as out of date, without reading it: the next screen that shows one reads it, whatever its freshness
 * time (PFI-201), so what a person changed here is never shown from before the change. The profile is read again on
 * session events only.
 */
export function watchOwnWrites(queryClient: QueryClient): () => void {
  setWriteObserver({
    sent: noteWriteSent,
    settled: (writeId, answered) => {
      noteWriteSettled(writeId, answered)
      void queryClient.invalidateQueries({ type: 'inactive', refetchType: 'none', predicate: (query) => query.queryKey[0] !== queryKeys.me[0] })
    },
  })
  return () => setWriteObserver(null)
}
