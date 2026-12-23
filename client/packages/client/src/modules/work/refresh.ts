import type { Query, QueryClient } from '@tanstack/react-query'
import type { Ticket } from '@penfii/contracts'
import { queryKeys } from '../../queryKeys'
import { invalidateNoted, isOwnWrite } from './ownWrites'

/** What the feed says kind of change a Ticket had. Comments and files change what a Ticket's tabs show, not the Ticket. */
const COMMENT_KINDS = new Set(['ticket.commented', 'ticket.comment_edited', 'ticket.comment_deleted'])
const FILE_KINDS = new Set(['ticket.file_attached', 'ticket.file_detached'])

/** `writeId`: the mark of the write that caused the change, when the frame named one (see ownWrites.ts). */
export type TicketChange = { ticketId: string; kind?: string; revisionNo?: number; writeId?: string }

/** Queries a frame of this tab's own write leaves alone (see ownWrites.ts); none when absent. */
type Skip = (query: Query) => boolean

function invalidate(queryClient: QueryClient, queryKey: readonly unknown[], skip?: Skip): Promise<unknown> {
  return invalidateNoted(queryClient, queryKey, { skip })
}

/**
 * Revisions of Tickets this tab changed itself, as the server answered them. The feed announces the same change a moment
 * later; that echo carries nothing the answer did not, so it is not read again. Only a frame that names a write of this
 * tab can be that echo: somebody else's reorder keeps the revision, and the server names a write to its own session only.
 */
const ownRevisions = new Map<string, number>()
const OWN_REMEMBERED = 200

export function noteOwnChange(ticketId: string, revisionNo: number): void {
  ownRevisions.delete(ticketId)
  ownRevisions.set(ticketId, revisionNo)
  if (ownRevisions.size > OWN_REMEMBERED) {
    const oldest = ownRevisions.keys().next().value
    if (oldest !== undefined) ownRevisions.delete(oldest)
  }
}

export function isOwnEcho(change: TicketChange): boolean {
  const own = ownRevisions.get(change.ticketId)
  const kind = change.kind ?? ''
  if (!isOwnWrite(change.writeId) || own === undefined || change.revisionNo === undefined || COMMENT_KINDS.has(kind) || FILE_KINDS.has(kind)) return false
  return change.revisionNo <= own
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
    invalidateNoted(queryClient, queryKey, { skip, only: (query) => !isHeld(query.queryKey) }),
  ])
}

/** The release reads the Board once if a read was held back, unless the caller is about to read it anyway (`flush: false`). */
export function holdBoardRefresh(queryClient: QueryClient, projectId: string): (flush?: boolean) => void {
  const entry = heldBoards.get(projectId) ?? { holds: 0, stale: false, queryClient }
  entry.holds += 1
  heldBoards.set(projectId, entry)
  let released = false
  return (flush = true) => {
    if (released) return
    released = true
    entry.holds -= 1
    if (entry.holds > 0) return
    heldBoards.delete(projectId)
    if (flush && entry.stale) void invalidateNoted(entry.queryClient, queryKeys.projectBoard(projectId))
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
function listQueries(projectId: string): Array<readonly unknown[]> {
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
    queryKeys.all.favorites,
    queryKeys.all.later,
  ]
}

/**
 * Marks stale what shows these changed Tickets, each query once however many Tickets changed (a bulk change of a hundred
 * is one read of the Board, not a hundred). Comment and file changes touch only the Ticket's own tabs.
 */
export function refreshTicketChanges(queryClient: QueryClient, projectId: string, changes: readonly TicketChange[], skip?: Skip, options: { board?: boolean } = {}): Promise<unknown> {
  let keys = ticketChangeKeys(queryClient, projectId, changes)
  // The caller brings the Board up to date itself (boardCards.ts).
  if (options.board === false) {
    const board = JSON.stringify(queryKeys.projectBoard(projectId))
    keys = keys.filter((queryKey) => JSON.stringify(queryKey) !== board)
  }
  return Promise.all(keys.map((queryKey) => invalidateTicketReads(queryClient, queryKey, skip)))
}

/** What shows these changed Tickets, each key once (the Board left out while a card move holds it back). */
export function ticketChangeKeys(queryClient: QueryClient, projectId: string, changes: readonly TicketChange[]): Array<readonly unknown[]> {
  const keys = new Map<string, readonly unknown[]>()
  const add = (key: readonly unknown[]) => keys.set(JSON.stringify(key), key)
  for (const change of changes) {
    for (const key of ticketQueries(queryClient, change)) add(key)
    const kind = change.kind ?? ''
    if (!COMMENT_KINDS.has(kind) && !FILE_KINDS.has(kind)) for (const key of listQueries(projectId)) add(key)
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
