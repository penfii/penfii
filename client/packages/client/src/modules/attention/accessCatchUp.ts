import type { QueryCache, QueryClient, QueryState } from '@tanstack/react-query'
import type { Space } from '@penfii/contracts'
import { queryKeys } from '../../queryKeys'

/**
 * What the user socket's `user.ready` asks the client to read again (PFI-137). The server gives each person a version of
 * what they may read (`accessVersion` at `GET /v1/me` and in the `user.ready` frame); it only moves when something that
 * decides who may read or write changed, so the same version twice means nothing access-dependent is out of date.
 */
export type Known = {
  /** The version last seen, and from where: `/v1/me` at the first connection, the last `user.ready` after it. */
  version: string | null
  /** When it was seen (ms): reads that finished before it were made before it was known to be current. */
  at: number
}

export type CatchUp =
  /** The version moved, is not known, or the frame has none: everything that depends on access is read again. */
  | 'everything'
  /** The first connection and the same version: only what finished before the version was seen is read again. */
  | 'earlier-reads'
  /** A reconnect and the same version: access is as it was, but a notice (Inbox, unread counts) may have been missed. */
  | 'notices'

export function catchUpFor(known: Known, ready: unknown, first: boolean): CatchUp {
  if (typeof ready !== 'string' || known.version === null || ready !== known.version) return 'everything'
  return first ? 'earlier-reads' : 'notices'
}

/**
 * When the read that gave a query its answer (or that is on the wire now) was started. The version is computed by the server
 * somewhere between the request of `/v1/me` and its answer, so a read is safe only if it was *sent* after that answer: one
 * that was sent earlier can have been answered by the server before a change that the version already includes, and still
 * arrive after `/v1/me`. When it finished says nothing about that.
 */
const fetchStarts = new WeakMap<object, number>()
const tracked = new WeakSet<QueryCache>()

/** Starts to note when every read of `cache` begins. Idempotent; it must run before the reads it is asked about start. */
export function trackFetchStarts(cache: QueryCache): void {
  if (tracked.has(cache)) return
  tracked.add(cache)
  cache.subscribe((event) => {
    if (event.type === 'updated' && event.action.type === 'fetch') fetchStarts.set(event.query, Date.now())
  })
}

/**
 * Whether the answer of a query (or the read on the wire for it) was sent before `at`, the moment `/v1/me` answered: it is read
 * again. A query with nothing to compare (no answer and nothing on the wire) has nothing to be out of date.
 */
export function readEarlier(query: object & { state: { dataUpdatedAt: number; fetchStatus: string } }, at: number): boolean {
  const { dataUpdatedAt, fetchStatus } = query.state
  const started = fetchStarts.get(query)
  if (started !== undefined && (dataUpdatedAt > 0 || fetchStatus === 'fetching')) return started < at
  // A read that began before the starts were noted: judged by when it finished, as an answer in flight is left alone.
  return dataUpdatedAt > 0 && dataUpdatedAt < at
}

type Keyed = { queryKey: readonly unknown[] }

/** Root keys that name one Project and nothing else first. */
const ONE_PROJECT: ReadonlySet<string> = new Set(['project-board', 'project-views', 'project-pins', 'project-planning', 'project-calendar', 'project-schedule'])

/** The one Project a query is about, with its Workspace where the key names it; `null` for every other query. */
function projectOf({ queryKey }: Keyed): { workspaceId: string | null; projectId: string } | null {
  const [root, first, second] = queryKey
  // `['project-board', projectId]` and the like. Not its lifecycle: that is read for a Project the Space no longer lists.
  if (ONE_PROJECT.has(String(root))) return typeof first === 'string' ? { workspaceId: null, projectId: first } : null
  // The Docs of one Project (`['doc-tree', workspaceId, projectId]` and the like), not those of the whole Workspace ('all').
  if (root !== 'doc-tree' && root !== 'doc-home' && root !== 'doc-recent' && root !== 'doc-activity' && root !== 'doc-trash') return null
  return typeof first === 'string' && typeof second === 'string' && second !== 'all' ? { workspaceId: first, projectId: second } : null
}

/** Whether a query is about one Project, so that a person let out of it would be answered "not found" (PFI-178). */
export const ofOneProject = (query: Keyed): boolean => projectOf(query) !== null

/**
 * Whether the Space, read for this catch-up, no longer lists the Project of a query, or lists it without the person taking
 * part in it. Nothing of that Project is shown then, and a read of it would be answered "not found". Only an answer of the
 * Space that came at or after `since` (the start of the catch-up) says so: a read that failed, is still on its way or never
 * came leaves the older answer, which is no proof that the Project is lost (access may have been given back meanwhile), so
 * the query is read as before. A key that names no Workspace is looked up in every Space held.
 */
export function ofLostProject(client: QueryClient, query: Keyed, since: number): boolean {
  const of = projectOf(query)
  if (!of) return false
  const spaces = of.workspaceId
    ? [client.getQueryState<Space>(queryKeys.space(of.workspaceId))]
    : client.getQueryCache().findAll({ queryKey: queryKeys.all.space }).map((space) => space.state as QueryState<Space>)
  const answered = (state: QueryState<Space> | undefined) => !!state?.data && state.status !== 'error' && state.fetchStatus !== 'fetching' && state.dataUpdatedAt >= since
  const listing = spaces.find((state) => state?.data?.projects.some((project) => project.id === of.projectId))
  if (listing) return answered(listing) && listing.data?.projects.find((project) => project.id === of.projectId)?.participating === false
  // Listed by none: proof only when no Space that could be the Project's is still waiting for, or was refused, its answer.
  return spaces.some(answered) && !spaces.some((state) => state?.status === 'error' || state?.fetchStatus === 'fetching')
}

/** How long the queries of one Project wait for the Space to answer before they are read without it. */
export const SPACE_WAIT_MS = 5000

/** `read` settled, or `ms` passed: whichever is first. A read that never settles must not hold back what waits for it. */
export function settledOrAfter(read: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    const done = () => { clearTimeout(timer); resolve() }
    read.then(done, done)
  })
}
