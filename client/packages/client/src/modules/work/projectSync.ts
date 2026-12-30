import { partialMatchKey, type Query, type QueryClient } from '@tanstack/react-query'
import type { ProjectBoard, ProjectFrame, ReceivedFrame, WorkflowDefinition } from '@penfii/contracts'
import { boardHeld, readOnceMore, refreshProject, refreshProjectTickets, refreshTicketChanges, ticketChangeKeys, type TicketChange } from './refresh'
import { queryKeys } from '../../data/queryKeys'
import { ownEcho } from '../../data/ownWrites'
import { applyBoardChanges, changedCards } from './boardCards'
import { invalidateOnNotice, tabHidden } from '../../data/hiddenTab'

/**
 * How a client keeps one Project's screens in step with the server.
 *
 * The server numbers every recorded change of a Project (`changeSeq`, no gaps, in commit order). The client remembers
 * the last number it holds (`lastSeq`) and sends it when it connects (the first time, the number the Board it holds
 * says, PFI-325; 0 when it has none):
 *  - the server replays what came after it (as ordinary `project.ticket.change` frames), then sends `project.ready`
 *    with the head of the feed (`headSeq`); the client then holds everything up to the head;
 *  - when the server cannot say what happened (a Sprint, Milestone or workflow change, a position it does not know,
 *    too far behind, a socket that lagged) it sends `project.resync_required`, and the client reads everything of the
 *    Project again (`refreshProject`).
 * A change record exists only for Ticket changes; the changes it cannot carry are announced as `resync_required`. A change
 * that does take a number but has no Ticket change to show (a Mirror placement) is announced as `resync_required` too,
 * with its `changeSeq`, so the client's position follows it.
 * A frame whose number is more than one past the last held (`lastSeq`) means something between was not delivered: the
 * Project is read as a whole again. (A hole can also come from a Ticket this person may not see, which the server
 * leaves out; that costs one extra read, never a wrong screen.)
 */
export type SyncState = {
  /** The last position of the Project's feed this client holds (0: none yet). */
  lastSeq: number
  /** `project.resync_required` came on this connection: its `project.ready` names the position to start from again. */
  rebaseline: boolean
  /** How many connections have begun: what waits from an earlier one says nothing about the current one. */
  connection: number
  /** A connection reached `project.ready` before. */
  connectedBefore: boolean
  /** The position the current connection asked to continue from. */
  askedAfter: number
  /** When the Board that was already held as this visit began was read (null: none was held). */
  cachedBoardAt: number | null
  /** Ticket changes that arrived within the last moment and are read together. */
  pending: Map<string, TicketChange>
  flushTimer: number
}

/** Frames of a burst (a bulk change, a replay) are read together once this long has passed without another. */
export const BATCH_MS = 150

export function newSyncState(): SyncState {
  return { lastSeq: 0, rebaseline: false, connection: 0, connectedBefore: false, askedAfter: 0, cachedBoardAt: null, pending: new Map(), flushTimer: 0 }
}

/** The state of a visit that begins now: what the Board held from an earlier one is noted. */
export function visitSyncState(queryClient: QueryClient, projectId: string): SyncState {
  const board = queryClient.getQueryState(queryKeys.projectBoard(projectId))
  return { ...newSyncState(), cachedBoardAt: board?.data === undefined ? null : board.dataUpdatedAt }
}

type Hello = { v: 1; type: 'hello'; afterChangeSeq: number }

/** How long the first hello waits for a Board that is being read for the first time (the server waits 30 s). */
export const BOARD_WAIT_MS = 10_000

/** The Board of the Project, when its first read is on the way. */
function boardBeingRead(queryClient: QueryClient, projectId: string) {
  const query = queryClient.getQueryCache().find<ProjectBoard>({ queryKey: queryKeys.projectBoard(projectId), exact: true })
  return query && query.state.data === undefined && query.state.fetchStatus === 'fetching' ? query : null
}

/** Calls `done` once the Board's first read has ended, however it ended, or after `withinMs`. */
function afterFirstRead(queryClient: QueryClient, projectId: string, done: () => void, withinMs?: number): void {
  let timer = 0
  const finish = () => {
    window.clearTimeout(timer)
    stop()
    done()
  }
  const stop = queryClient.getQueryCache().subscribe(() => {
    if (!boardBeingRead(queryClient, projectId)) finish()
  })
  if (withinMs !== undefined) timer = window.setTimeout(finish, withinMs)
}

/** What to send as soon as the socket opens: the first time, this may wait for the Board that is being read. */
export function helloFor(queryClient: QueryClient, projectId: string, state: SyncState): Hello | Promise<Hello> {
  const say = (): Hello => {
    if (!state.connectedBefore && state.lastSeq === 0) state.lastSeq = queryClient.getQueryData<ProjectBoard>(queryKeys.projectBoard(projectId))?.changeSeq ?? 0
    state.askedAfter = state.lastSeq
    return { v: 1, type: 'hello', afterChangeSeq: state.lastSeq }
  }
  // The server sends `project.ready` once per connection: a resync of an earlier one must not stand for this one's, which
  // has to read what has no number (a Sprint, Milestone or workflow change while the line was down is not replayed).
  state.rebaseline = false
  state.connection += 1
  if (state.connectedBefore || state.lastSeq > 0 || !boardBeingRead(queryClient, projectId)) return say()
  return new Promise((resolve) => afterFirstRead(queryClient, projectId, () => resolve(say()), BOARD_WAIT_MS))
}

/** Marks a query of the Project stale and reads it where it is shown, without cutting off a first read on its way. */
function again(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<unknown> {
  return invalidateOnNotice(queryClient, queryKey, { keepFirstReads: true })
}

/**
 * Reads the Board once if it does not show everything up to `head` (a server that says no number: always). A Board still
 * being read for the first time is judged when it arrives.
 */
function readBoardIfBehind(queryClient: QueryClient, projectId: string, head: number | null): void {
  if (boardBeingRead(queryClient, projectId)) {
    afterFirstRead(queryClient, projectId, () => readBoardIfBehind(queryClient, projectId, head))
    return
  }
  const held = queryClient.getQueryData<ProjectBoard>(queryKeys.projectBoard(projectId))?.changeSeq
  if (held !== undefined && head !== null && held >= head) return
  if (!boardHeld(projectId)) void again(queryClient, queryKeys.projectBoard(projectId))
}

/**
 * What every `project.ready` reads: what has no number in the feed, so no replay brings it. The Board is read only when a
 * State changed (its cards say which workflow they were read with) or it has Mirrors, which the card read cannot answer.
 */
function readUnnumbered(queryClient: QueryClient, projectId: string, boardRead: boolean): void {
  for (const key of [queryKeys.projectPlanning(projectId), queryKeys.projectSchedule(projectId), queryKeys.projectCalendar(projectId), queryKeys.projectStatusSummary(projectId)]) {
    void again(queryClient, key)
  }
  const board = () => queryClient.getQueryData<ProjectBoard>(queryKeys.projectBoard(projectId))
  const mirrors = board()?.columns?.some((column) => (column.mirrors?.length ?? 0) > 0) === true
  // Hidden, the workflow is not read now, so there is nothing to compare yet: the Board is marked with it.
  if ((mirrors || tabHidden()) && !boardRead && !boardHeld(projectId)) void again(queryClient, queryKeys.projectBoard(projectId))
  const compare = () => {
    const version = queryClient.getQueryData<WorkflowDefinition>(queryKeys.projectWorkflow(projectId))?.version
    const shown = board()?.workflowVersion
    if (!boardRead && !mirrors && !tabHidden() && version !== undefined && shown !== undefined && version !== shown && !boardHeld(projectId)) {
      void again(queryClient, queryKeys.projectBoard(projectId))
    }
  }
  void again(queryClient, queryKeys.projectWorkflow(projectId)).then(() => {
    // A read that failed says nothing about the version: compared when the next one has worked.
    if (queryClient.getQueryState(queryKeys.projectWorkflow(projectId))?.status === 'error') afterNextSuccess(queryClient, queryKeys.projectWorkflow(projectId), compare)
    else compare()
  })
}

/** Calls `done` once, when this query has next been read successfully; forgotten when the query is dropped. */
function afterNextSuccess(queryClient: QueryClient, queryKey: readonly unknown[], done: () => void): void {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true })
  if (!query) return
  const before = query.state.dataUpdateCount
  const stop = queryClient.getQueryCache().subscribe((event) => {
    if (event.query !== query) return
    if (event.type === 'removed') return stop()
    if (query.state.status !== 'success' || query.state.dataUpdateCount === before) return
    stop()
    done()
  })
}

type Skip = (query: Query) => boolean

/** Reads what the changes collected so far touch, each query once. */
export function flushChanges(queryClient: QueryClient, projectId: string, state: SyncState): void {
  window.clearTimeout(state.flushTimer)
  state.flushTimer = 0
  if (state.pending.size === 0) return
  const changes = [...state.pending.values()]
  state.pending.clear()
  // Nobody looks: everything they touch is marked and read when the tab is seen, and no cards are fetched meanwhile.
  if (tabHidden()) {
    void refreshTicketChanges(queryClient, projectId, changes)
    return
  }
  // One read for the batch: reading a query twice would cancel the first read. What this tab read after the answers of
  // its own writes in the batch is left alone, unless a change by somebody else in the same batch touches it too.
  const read = (cards: string[] | null, skip?: Skip) => {
    void refreshTicketChanges(queryClient, projectId, changes, skip, { board: cards === null })
    if (cards) applyBoardChanges(queryClient, projectId, cards)
  }
  const marked = changes.filter((change) => change.writeId !== undefined)
  if (marked.length === 0) return read(changedCards(changes))
  const others = changes.filter((change) => change.writeId === undefined)
  const othersTouch = ticketChangeKeys(queryClient, projectId, others)
  const touchedByOthers = (query: Query) => othersTouch.some((key) => partialMatchKey(query.queryKey, key))
  const echo = (skip: Skip) => {
    // When the Board was read after this tab's writes were answered it holds them, and only the others' cards are
    // missing. So a change by somebody else is read the same way whether or not it shares a batch with an echo.
    const board = queryClient.getQueryCache().find({ queryKey: queryKeys.projectBoard(projectId), exact: true })
    read(board && skip(board) ? changedCards(others) : null, (query) => skip(query) && !touchedByOthers(query))
  }
  if (!ownEcho(marked.map((change) => change.writeId), echo, (query) => readOnceMore(queryClient, projectId, query))) read(null)
}

/** Forgets what was collected and not yet read (the Project is read as a whole instead, or nobody looks any more). */
export function dropChanges(state: SyncState): void {
  window.clearTimeout(state.flushTimer)
  state.flushTimer = 0
  state.pending.clear()
}

type Frame = ReceivedFrame<ProjectFrame>

/** Applies one frame of a Project socket to the cache. Frames of another Project and malformed frames do nothing. */
export function handleProjectFrame(queryClient: QueryClient, projectId: string, state: SyncState, data: unknown): void {
  if (typeof data !== 'object' || data === null) return
  const frame = data as Frame
  if (frame.projectId !== projectId) return
  const seq = typeof frame.changeSeq === 'number' ? frame.changeSeq : null
  if (frame.type === 'project.ticket.change' && typeof frame.ticketId === 'string') {
    // Held already (a replay and a live frame can both carry it).
    if (seq !== null && seq <= state.lastSeq) return
    // A hole is only meaningful once there is a position to compare with: before `project.ready` the first number is the
    // start, and after it a Project that had no change yet is at position 0.
    const gap = seq !== null && state.connectedBefore && seq > state.lastSeq + 1
    if (seq !== null) state.lastSeq = seq
    if (gap) {
      dropChanges(state)
      void refreshProject(queryClient, projectId)
      return
    }
    const change: TicketChange = {
      ticketId: frame.ticketId,
      kind: typeof frame.changeKind === 'string' ? frame.changeKind : undefined,
      writeId: typeof frame.writeId === 'string' ? frame.writeId : undefined,
    }
    // A later change of the same Ticket says at least what an earlier one did, except that comment and file changes
    // are about other tabs: those are kept apart.
    state.pending.set(`${change.ticketId}:${change.kind ?? ''}`, change)
    if (!state.flushTimer) state.flushTimer = window.setTimeout(() => flushChanges(queryClient, projectId, state), BATCH_MS)
  } else if (frame.type === 'project.resync_required') {
    // A change that took a number in the Project's feed without a Ticket change to carry it (a Mirror placement) names the
    // number here. The Project is read as a whole below, which holds everything up to it, so the position moves past it and
    // the next Ticket change (the next number) is no hole. The server never invents a number: a frame without one (a Sprint,
    // a workflow change) leaves the position alone.
    if (seq !== null && seq > state.lastSeq) state.lastSeq = seq
    const before = new Set(state.pending.values())
    const connection = state.connection
    const own = ownEcho(frame.writeId, (skip) => {
      // The echo of this tab's own write (a Sprint, Milestone, workflow or calendar change): what this tab read again
      // after the answer holds it, everything else is read again. The changes collected before this frame are older
      // than the write, so they are covered too (as `dropChanges` does below); any that came while it waited are kept.
      if (connection === state.connection) state.rebaseline = true
      for (const [key, change] of state.pending) if (before.has(change)) state.pending.delete(key)
      if (state.pending.size === 0) dropChanges(state)
      void refreshProject(queryClient, projectId, skip)
    }, (query) => readOnceMore(queryClient, projectId, query))
    if (own) return
    state.rebaseline = true
    dropChanges(state)
    void refreshProject(queryClient, projectId)
  } else if (frame.type === 'project.ready') {
    const head = typeof frame.headSeq === 'number' ? frame.headSeq : null
    const first = !state.connectedBefore
    // The server's feed is behind what this client holds (a restored database): it cannot be trusted.
    const behind = head !== null && head < state.lastSeq
    // `resync_required` came before: the whole Project has just been read.
    if (!state.rebaseline) {
      if (behind || (!first && state.askedAfter === 0)) {
        // Behind, or reconnected without a position to continue from: nothing was replayed, so read the Project again.
        void refreshProject(queryClient, projectId)
        if (behind) state.rebaseline = true
      } else {
        // Asked from a position, the replay brings the changes of the Tickets; asked from 0, the Board may be older than the head.
        const fromNothing = first && state.askedAfter === 0
        // A Board from an earlier visit may hold old names of Sprints, Milestones and labels, which have no number.
        const old = first && state.cachedBoardAt !== null && queryClient.getQueryState(queryKeys.projectBoard(projectId))?.dataUpdatedAt === state.cachedBoardAt
        if (old) {
          if (!boardHeld(projectId)) void again(queryClient, queryKeys.projectBoard(projectId))
        } else if (fromNothing) readBoardIfBehind(queryClient, projectId, head)
        readUnnumbered(queryClient, projectId, fromNothing || old)
      }
    }
    // A Ticket read before the socket was ready may have changed in between.
    if (first) void refreshProjectTickets(queryClient, projectId)
    if (head !== null) state.lastSeq = state.rebaseline ? head : Math.max(state.lastSeq, head)
    state.rebaseline = false
    state.connectedBefore = true
  }
}
