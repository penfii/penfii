import { focusManager, onlineManager, type QueryClient } from '@tanstack/react-query'
import type { ConversationCounts, Space } from '@penfii/contracts'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { currentFor, DEFAULT_STALE_MS } from '../../data/freshness'
import { readAgain } from '../../data/readAgain'

/**
 * A new message, an edit or a read moves unread counts and DM previews, which are read for the conversations concerned
 * instead of reading the Space (PFI-222). The values are absolute, so a repeated or late notice adds nothing.
 * Whenever they cannot be shown to end as a read of the Space would, the Space is read.
 */

/** What the server answers in one request. */
const MOST = 1000

/** The Space with these conversations as the server counts them now, or `null` when the answer does not fit it. */
export function withCounts(space: Space, asked: readonly string[], answer: ConversationCounts): Space | null {
  const now = new Map(answer.items.map((item) => [item.conversationId, item]))
  // Not answered: it is gone, or no longer the person's to read.
  if (asked.some((id) => !now.has(id))) return null
  const channels = space.channels.map((channel) => {
    const count = now.get(channel.conversationId)?.unreadCount
    return count === undefined || count === channel.unreadCount ? channel : { ...channel, unreadCount: count }
  })
  let unfit = false
  const dms = space.dms.map((dm) => {
    const item = now.get(dm.conversationId)
    if (!item) return dm
    // A DM nothing was said in is not listed, and says so by a number the answer lacks; and where a DM that lost its
    // last text goes among those without one depends on when it was made, which this side does not hold.
    if ((dm.lastMessageSeq === 0 && (item.unreadCount > 0 || item.lastMessageAt !== null)) || (dm.lastMessageAt !== null && item.lastMessageAt === null)) unfit = true
    return { ...dm, unreadCount: item.unreadCount, lastMessagePreview: item.lastMessagePreview ?? null, lastMessageAt: item.lastMessageAt ?? null }
  })
  if (unfit) return null
  // The server's order: the latest message first, those without one last (their order among themselves is kept).
  const at = (value: string | null) => (value === null ? -Infinity : Date.parse(value))
  dms.sort((left, right) => (at(left.lastMessageAt) === at(right.lastMessageAt) ? 0 : at(right.lastMessageAt) - at(left.lastMessageAt)))
  return { ...space, channels, dms }
}

/** Conversations waiting to be counted, one queue per Workspace. */
type Queue = { ids: Set<string>; running: boolean }
const queues = new WeakMap<QueryClient, Map<string, Queue>>()

/** Counts these conversations of a Workspace's Space again. */
export function applyCounts(queryClient: QueryClient, workspaceId: string, ids: readonly string[]): void {
  const workspaces = queues.get(queryClient) ?? new Map<string, Queue>()
  queues.set(queryClient, workspaces)
  const queue = workspaces.get(workspaceId) ?? { ids: new Set<string>(), running: false }
  workspaces.set(workspaceId, queue)
  for (const id of ids) queue.ids.add(id)
  if (queue.running) return
  queue.running = true
  void (async () => {
    // One at a time, so that an older answer never lands after a newer one.
    while (queue.ids.size > 0) {
      const next = [...queue.ids]
      queue.ids.clear()
      // A read of the whole Space covers what has queued up meanwhile too.
      if (!(await countOnce(queryClient, workspaceId, next))) queue.ids.clear()
    }
    queue.running = false
  })()
}

const listedIn = (space: Space) => new Set([...space.channels, ...space.dms].map((item) => item.conversationId))

/**
 * Messages came to conversations this person counts. `ids` names them; without it, any may have changed. A Space that
 * lists them counts them again. A conversation that no held Space lists (a channel made since, a first message of a new
 * DM) is only found by reading the Space. `workspaceId` says whose they are, so no other Workspace's Space is touched;
 * a server that does not send it may mean any.
 */
export function unreadChanged(queryClient: QueryClient, ids: readonly string[] | undefined, workspaceId?: string): void {
  const queryKey = workspaceId === undefined ? queryKeys.all.space : queryKeys.space(workspaceId)
  if (!ids) return void readAgain(queryClient, queryKey)
  const spaces = queryClient.getQueriesData<Space>({ queryKey }).map(([queryKey, space]) => ({ queryKey, listed: space ? listedIn(space) : null }))
  // Listed by some Space held: then it is that Workspace's, not news to the others.
  const unknown = ids.filter((id) => !spaces.some((space) => space.listed?.has(id)))
  for (const { queryKey, listed } of spaces) {
    if (!listed || unknown.length > 0) void readAgain(queryClient, queryKey)
    else {
      const mine = ids.filter((id) => listed.has(id))
      if (mine.length > 0) applyCounts(queryClient, String(queryKey[1]), mine)
    }
  }
}

/**
 * Coming back to the tab reads a Space only once it is old, and nothing pushes what this person read in another tab or on
 * another device meanwhile. So a Space that is still current has its listed conversations counted again; one that is not
 * is read by the focus itself. Not while reads are held (offline, or signing out).
 */
export function countOnReturn(queryClient: QueryClient): () => void {
  return focusManager.subscribe((focused) => {
    if (!focused || !onlineManager.isOnline()) return
    for (const query of queryClient.getQueryCache().findAll({ queryKey: queryKeys.all.space })) {
      const space = query.state.data as Space | undefined
      if (!space || query.getObserversCount() === 0 || query.state.fetchStatus !== 'idle' || query.isStaleByTime(currentFor(DEFAULT_STALE_MS)())) continue
      const ids = [...listedIn(space)]
      if (ids.length > 0) applyCounts(queryClient, String(query.queryKey[1]), ids)
    }
  })
}

/** Whether the counts went into the Space; otherwise the whole Space has been asked for. */
async function countOnce(queryClient: QueryClient, workspaceId: string, ids: readonly string[]): Promise<boolean> {
  const queryKey = queryKeys.space(workspaceId)
  const find = () => queryClient.getQueryCache().find<Space>({ queryKey, exact: true })
  const query = find()
  // A read on the wire may have left before the change, so it is let finish and counted after. Starting it over, as an
  // invalidation would, asked for the whole Space once more for every notice that came meanwhile.
  if (query?.state.data !== undefined && query.state.fetchStatus === 'fetching') await query.fetch().catch(() => undefined)
  const whole = () => {
    void readAgain(queryClient, queryKey)
    return false
  }
  // Only a Space that is on screen and current takes counts: otherwise a read that is due would be taken for done.
  const current = () => query !== undefined && find() === query && query.getObserversCount() > 0 && !query.state.isInvalidated && query.state.fetchStatus === 'idle'
  if (!current() || !query?.state.data) return whole()
  const { data, dataUpdateCount, dataUpdatedAt } = query.state
  try {
    if (ids.length > MOST) return whole()
    const answer = await api.getConversationCounts(workspaceId, [...ids])
    // A whole read that landed meanwhile may be newer than this answer.
    if (!current() || query.state.dataUpdateCount !== dataUpdateCount) return whole()
    const space = withCounts(data, ids, answer)
    if (!space) return whole()
    // The Space keeps the time of its last whole read: what waits for an answer of the Space after an access change
    // (accessCatchUp.ts) must not take counts for one.
    queryClient.setQueryData(queryKey, space, { updatedAt: dataUpdatedAt })
  } catch {
    return whole()
  }
  return true
}
