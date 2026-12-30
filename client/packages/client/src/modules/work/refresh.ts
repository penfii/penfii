import { partialMatchKey, type Query, type QueryClient } from '@tanstack/react-query'
import type { ProjectPlanning, Ticket } from '@penfii/contracts'
import { queryKeys } from '../../data/queryKeys'
import { invalidateNoted } from '../../data/ownWrites'
import { invalidateOnNotice } from '../../data/hiddenTab'

/** What the feed says kind of change a Ticket had. Comments and files change what a Ticket's tabs show, not the Ticket. */
const COMMENT_KINDS = new Set(['ticket.commented', 'ticket.comment_edited', 'ticket.comment_deleted'])
const FILE_KINDS = new Set(['ticket.file_attached', 'ticket.file_detached'])
/** Changes that move a Ticket into or out of the Project's trash and archive lists. */
const SHELF_KINDS = new Set(['ticket.trashed', 'ticket.restored_from_trash', 'ticket.archived', 'ticket.unarchived'])

/** `writeId`: the mark of the write that caused the change, when the frame named one (see ownWrites.ts). */
export type TicketChange = { ticketId: string; kind?: string; writeId?: string }

/** Queries a frame of this tab's own write leaves alone (see ownWrites.ts); none when absent. */
type Skip = (query: Query) => boolean

function invalidate(queryClient: QueryClient, queryKey: readonly unknown[], skip?: Skip): Promise<unknown> {
  return invalidateOnNotice(queryClient, queryKey, { skip })
}

/**
 * While a card is being moved the Board on screen shows where it is going. A read of the Board that was started before the
 * server has answered would put it back; so Board reads are held back until the move is over, then done once.
 */
const heldBoards = new Map<string, { holds: number; stale: boolean; queryClient: QueryClient }>()
const pendingTrash = new WeakMap<QueryClient, Set<string>>()

function belongsToTicket(key: readonly unknown[], ticketId: string): boolean {
  const [kind, id] = key
  return id === ticketId && typeof kind === 'string' && (kind === 'ticket' || kind.startsWith('ticket-'))
}

/** Keep detail reads paused during a local trash command and until its panel closes. */
export function holdTicketReadsForTrash(queryClient: QueryClient, ticketId: string): () => void {
  const held = pendingTrash.get(queryClient) ?? new Set()
  held.add(ticketId)
  pendingTrash.set(queryClient, held)
  void queryClient.cancelQueries({ predicate: (query) => belongsToTicket(query.queryKey, ticketId) })
  return () => { held.delete(ticketId) }
}

function invalidateTicketReads(queryClient: QueryClient, queryKey: readonly unknown[], skip?: Skip): Promise<unknown> {
  const held = pendingTrash.get(queryClient)
  if (!held?.size) return invalidate(queryClient, queryKey, skip)
  const isHeld = (key: readonly unknown[]) => typeof key[1] === 'string' && held.has(key[1]) && belongsToTicket(key, key[1])
  return Promise.all([
    invalidateNoted(queryClient, queryKey, { skip, only: (query) => isHeld(query.queryKey), refetchType: 'none' }),
    invalidateOnNotice(queryClient, queryKey, { skip, only: (query) => !isHeld(query.queryKey) }),
  ])
}

/** Reads one query of the Project once more, by the rules of any notice: not a Board or a Ticket that is held back now, nor in a hidden tab. */
export function readOnceMore(queryClient: QueryClient, projectId: string, query: Query): void {
  if (partialMatchKey(query.queryKey, queryKeys.projectBoard(projectId)) && boardHeld(projectId)) return
  void invalidateTicketReads(queryClient, query.queryKey, (other) => other !== query)
}

/**
 * The release reads the Board once if a read was held back, unless the caller is about to read it anyway (`flush: false`).
 * It answers whether one was held back: the caller that reads less than the whole Board then has to read all of it.
 */
export function holdBoardRefresh(queryClient: QueryClient, projectId: string): (flush?: boolean) => boolean {
  const entry = heldBoards.get(projectId) ?? { holds: 0, stale: false, queryClient }
  entry.holds += 1
  heldBoards.set(projectId, entry)
  let released = false
  return (flush = true) => {
    if (released) return false
    released = true
    entry.holds -= 1
    if (entry.holds > 0) return entry.stale
    heldBoards.delete(projectId)
    if (flush && entry.stale) void invalidateNoted(entry.queryClient, queryKeys.projectBoard(projectId))
    return entry.stale
  }
}

/** Whether a Board read is to be held back now (and remembered for later). */
export function boardHeld(projectId: string): boolean {
  const entry = heldBoards.get(projectId)
  if (!entry) return false
  entry.stale = true
  return true
}

function ticketOf(queryClient: QueryClient, ticketId: string): Ticket | undefined {
  return queryClient.getQueryData<Ticket>(queryKeys.ticket(ticketId))
}

/**
 * The parent of a Ticket this tab shows: from the Ticket itself when it is held, otherwise from the child list of a parent that
 * lists it. A child seen only in its parent's list (its own detail never opened) still moves that parent's progress.
 */
function parentOf(queryClient: QueryClient, ticketId: string): string | undefined {
  const held = ticketOf(queryClient, ticketId)?.parentId
  if (held) return held
  for (const [key, children] of queryClient.getQueriesData<Ticket[]>({ queryKey: queryKeys.all.ticketChildren })) {
    if (Array.isArray(children) && children.some((child) => child.id === ticketId)) return key[1] as string
  }
  return undefined
}

/** The queries about one Ticket, by what changed. Another Ticket is touched only where it shows this one: its parent. */
function ticketQueries(queryClient: QueryClient, change: TicketChange): Array<readonly unknown[]> {
  const { ticketId } = change
  const kind = change.kind ?? ''
  if (COMMENT_KINDS.has(kind)) return [queryKeys.ticketComments(ticketId), queryKeys.ticketActivity(ticketId)]
  if (FILE_KINDS.has(kind)) return [queryKeys.ticketAttachments(ticketId), queryKeys.ticketActivity(ticketId)]
  const parentId = parentOf(queryClient, ticketId)
  const own: Array<readonly unknown[]> = [
    queryKeys.ticket(ticketId),
    queryKeys.ticketChildren(ticketId),
    queryKeys.ticketActivity(ticketId),
    queryKeys.ticketHistory(ticketId),
    queryKeys.all.ticketRevisions(ticketId),
    // A dependency shows on both ends, and the other end is not known here.
    queryKeys.all.ticketDependencies,
  ]
  // A child's change also moves the parent's progress and the parent's child list.
  if (parentId) own.push(queryKeys.ticket(parentId), queryKeys.ticketChildren(parentId))
  // Called without a kind (a change this tab made): everything about the Ticket may differ.
  if (!change.kind) own.push(queryKeys.ticketComments(ticketId), queryKeys.ticketAttachments(ticketId))
  return own
}

/** The queries of the Project and of the places that list Tickets, which a change of a Ticket field may move. */
function listQueries(queryClient: QueryClient, projectId: string): Array<readonly unknown[]> {
  return [
    queryKeys.projectBoard(projectId),
    queryKeys.projectPlanning(projectId),
    // The Project page's counts by state (status summary) are counted from the same Tickets.
    queryKeys.projectStatusSummary(projectId),
    // The Timeline draws schedules, assignees and dependencies from its own list.
    queryKeys.projectSchedule(projectId),
    // Team and Workspace scopes show the same Tickets, and a Sprint's list is built from them.
    queryKeys.all.scopeDataset,
    queryKeys.all.sprintResults,
    // The figures of a running Sprint, and the counts in its open close dialog, are of the same Tickets.
    ...runningReports(queryClient, projectId),
    queryKeys.all.sprintPreview,
  ]
}

/** The reports held, without those of Sprints that are over: their figures are recorded and follow no Ticket. */
function runningReports(queryClient: QueryClient, projectId: string): Array<readonly unknown[]> {
  const over = new Set(queryClient.getQueryData<ProjectPlanning>(queryKeys.projectPlanning(projectId))?.sprints.filter((sprint) => sprint.state === 'COMPLETED' || sprint.state === 'CANCELED').map((sprint) => sprint.id))
  return queryClient.getQueryCache().findAll({ queryKey: queryKeys.all.sprintReport }).map((query) => query.queryKey).filter((key) => !over.has(key[1] as string))
}

/**
 * The personal lists (favorites, saved for later) show a Ticket's title and state only when the Ticket is on them. Where
 * that cannot be told (nothing held yet, a shape not known), they are read.
 */
function personalQueries(queryClient: QueryClient, ticketId: string): Array<readonly unknown[]> {
  return [queryKeys.all.favorites, queryKeys.all.later].filter((queryKey) => {
    const held = queryClient.getQueriesData({ queryKey })
    return held.length === 0 || held.some(([, list]) => !Array.isArray(list) || list.some((entry) => (entry as { targetId?: unknown }).targetId === ticketId))
  })
}

/**
 * Marks stale what shows these changed Tickets, each query once however many Tickets changed (a bulk change of a hundred
 * is one read of the Board, not a hundred). Comment and file changes touch only the Ticket's own tabs.
 */
export function refreshTicketChanges(queryClient: QueryClient, projectId: string, changes: readonly TicketChange[], skip?: Skip, options: { board?: boolean; onlyListed?: boolean } = {}): Promise<unknown> {
  let keys = ticketChangeKeys(queryClient, projectId, changes, options.onlyListed)
  // The caller brings the Board up to date itself (boardCards.ts).
  if (options.board === false) {
    const board = JSON.stringify(queryKeys.projectBoard(projectId))
    keys = keys.filter((queryKey) => JSON.stringify(queryKey) !== board)
  }
  return Promise.all(keys.map((queryKey) => invalidateTicketReads(queryClient, queryKey, skip)))
}

/** What shows these changed Tickets, each key once (the Board left out while a card move holds it back). */
export function ticketChangeKeys(queryClient: QueryClient, projectId: string, changes: readonly TicketChange[], onlyListed = false): Array<readonly unknown[]> {
  const keys = new Map<string, readonly unknown[]>()
  const add = (key: readonly unknown[]) => keys.set(JSON.stringify(key), key)
  for (const change of changes) {
    for (const key of ticketQueries(queryClient, change)) add(key)
    const kind = change.kind ?? ''
    if (!COMMENT_KINDS.has(kind) && !FILE_KINDS.has(kind)) {
      // A Ticket that comes back from the archive or the trash is on no list held, so those changes (and one that says
      // no kind) read the personal lists whatever they hold.
      const all = !onlyListed && (!change.kind || SHELF_KINDS.has(kind))
      for (const key of [...listQueries(queryClient, projectId), ...(all ? [queryKeys.all.favorites, queryKeys.all.later] : personalQueries(queryClient, change.ticketId))]) add(key)
    }
    if (SHELF_KINDS.has(kind)) {
      add(queryKeys.projectTrash(projectId))
      add(queryKeys.projectArchive(projectId))
    }
  }
  const board = JSON.stringify(queryKeys.projectBoard(projectId))
  if (keys.has(board) && boardHeld(projectId)) keys.delete(board)
  return [...keys.values()]
}

/**
 * Marks stale every Ticket of the Project this tab holds, with what hangs off each (comments, files, children,
 * history). A Ticket read before the Project socket was ready may have changed in between, and the socket replays
 * nothing on its first connection.
 */
export function refreshProjectTickets(queryClient: QueryClient, projectId: string): Promise<unknown> {
  const keys = new Map<string, readonly unknown[]>()
  for (const [, ticket] of queryClient.getQueriesData<Ticket>({ queryKey: queryKeys.all.ticket })) {
    if (ticket?.projectId !== projectId) continue
    for (const key of ticketQueries(queryClient, { ticketId: ticket.id })) keys.set(JSON.stringify(key), key)
  }
  return Promise.all([...keys.values()].map((queryKey) => invalidateTicketReads(queryClient, queryKey)))
}

/** Marks everything that shows this Ticket as stale after this tab changed it. */
export function refreshTicket(queryClient: QueryClient, ticketId: string, projectId: string): Promise<unknown> {
  const keys = ticketChangeKeys(queryClient, projectId, [{ ticketId }])
  // Read after this tab's write was answered: the Project socket's frame of the same write leaves these alone.
  return Promise.all(keys.map((queryKey) => invalidateTicketReads(queryClient, queryKey)))
}

/**
 * Everything a Project's screens show may be out of date (the live feed could not say what changed, or the person
 * was away): every query of the Project and of its Tickets is marked stale, and the ones on screen are read again.
 * This is the answer to `project.resync_required`; a change that names its Ticket uses `refreshTicket`.
 */
export function refreshProject(queryClient: QueryClient, projectId: string, skip?: Skip): Promise<unknown> {
  return Promise.all([
    boardHeld(projectId) ? undefined : invalidate(queryClient, queryKeys.projectBoard(projectId), skip),
    invalidate(queryClient, queryKeys.projectPlanning(projectId), skip),
    invalidate(queryClient, queryKeys.projectSchedule(projectId), skip),
    invalidate(queryClient, queryKeys.projectCalendar(projectId), skip),
    invalidate(queryClient, queryKeys.projectWorkflow(projectId), skip),
    invalidate(queryClient, queryKeys.projectStatusSummary(projectId), skip),
    invalidate(queryClient, queryKeys.projectVelocity(projectId), skip),
    invalidate(queryClient, queryKeys.projectLabels(projectId), skip),
    invalidate(queryClient, queryKeys.projectMembers(projectId), skip),
    invalidate(queryClient, queryKeys.projectTypes(projectId), skip),
    invalidate(queryClient, queryKeys.projectTrash(projectId), skip),
    invalidate(queryClient, queryKeys.projectArchive(projectId), skip),
    invalidate(queryClient, queryKeys.projectViews(projectId), skip),
    // Tickets are keyed by their own id, not by Project: every loaded one, with what hangs off it.
    invalidateTicketReads(queryClient, queryKeys.all.ticket, skip),
    invalidateTicketReads(queryClient, queryKeys.all.ticketChildren, skip),
    invalidateTicketReads(queryClient, queryKeys.all.ticketDependencies, skip),
    invalidateTicketReads(queryClient, queryKeys.all.ticketActivity, skip),
    invalidateTicketReads(queryClient, queryKeys.all.ticketComments, skip),
    invalidateTicketReads(queryClient, queryKeys.all.ticketAttachments, skip),
    invalidateTicketReads(queryClient, queryKeys.all.ticketHistory, skip),
    invalidateTicketReads(queryClient, queryKeys.all.ticketRevision, skip),
    // What a past revision shows of others depends on what may be read now.
    invalidateTicketReads(queryClient, queryKeys.all.ticketSnapshot, skip),
    // Sprint lists and reports, and the Team and Workspace scopes that show the same Tickets.
    invalidate(queryClient, queryKeys.all.sprintResults, skip),
    invalidate(queryClient, queryKeys.all.sprintReport, skip),
    invalidate(queryClient, queryKeys.all.sprintPreview, skip),
    invalidate(queryClient, queryKeys.all.sprintArchiveSchedule, skip),
    invalidate(queryClient, queryKeys.all.scopeDataset, skip),
    invalidate(queryClient, queryKeys.all.favorites, skip),
    invalidate(queryClient, queryKeys.all.later, skip),
  ])
}
