import type { QueryClient } from '@tanstack/react-query'
import type { BoardCards, ProjectBoard } from '@penfii/contracts'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { readAgain } from '../../data/readAgain'
import { markOwnRefresh } from '../../data/ownWrites'
import { boardHeld, refreshTicketChanges, type TicketChange } from './refresh'

/**
 * A teammate's change of a few Tickets is brought into the Board this tab holds by reading their cards, not the Board
 * (PFI-221). Whenever that cannot be shown to end as a read of the whole Board would, the whole Board is read.
 */

/** Past this many changed Tickets in one batch, one read of the Board is the cheaper one. */
const BULK = 20
/** What the server answers in one request. */
const MOST = 50
/** Changes that move what the cards route does not answer: a removed dependency, a Ticket or a Mirror changing place. */
const WHOLE = /^ticket\.(dependency_|mirror_|moved|move_project|project_moved|exploded)/
/** Comments and files change a Ticket's tabs, not its card. */
const NO_CARD = /^ticket\.(commented|comment_|file_)/

/** The Tickets whose cards to read for these changes, or `null` when the whole Board has to be read. */
export function changedCards(changes: readonly TicketChange[]): string[] | null {
  // What this tab wrote itself is read whole, as before.
  if (changes.some((change) => change.writeId !== undefined)) return null
  const cards = changes.filter((change) => !NO_CARD.test(change.kind ?? ''))
  if (cards.some((change) => !change.kind || WHOLE.test(change.kind))) return null
  const ids = [...new Set(cards.map((change) => change.ticketId))]
  return ids.length > BULK ? null : ids
}

/**
 * The Tickets to ask about: the changed ones, and by what the Board held before, the parent one of them may have left and
 * the children that name one of them. (The server adds what is so now.)
 */
function withHeld(board: ProjectBoard, ids: readonly string[]): string[] {
  const changed = new Set(ids)
  const all = new Set(ids)
  for (const column of board.columns) {
    for (const card of column.tickets) {
      if (changed.has(card.id) && card.parentId) all.add(card.parentId)
      if (card.parentId && changed.has(card.parentId)) all.add(card.id)
    }
  }
  return [...all]
}

/** The Board with these cards as the server has them, or `null` when they do not fit the Board held. */
export function withBoardCards(board: ProjectBoard, answer: BoardCards): ProjectBoard | null {
  if (answer.workflowVersion !== board.workflowVersion) return null
  const named = new Set(answer.cards.map((card) => card.id))
  // A Mirror is another Project's Ticket: its card, and its dependency counts, are not answered.
  const mirrors = board.columns.flatMap((column) => column.mirrors ?? [])
  if (mirrors.some(({ ticket }) => named.has(ticket.id) || (ticket.dependencies?.blockedBy ?? 0) + (ticket.dependencies?.blocks ?? 0) > 0)) return null
  const columns = board.columns.map((column) => ({ ...column, tickets: column.tickets.filter((card) => !named.has(card.id)) }))
  // In Board order, so the card above one that is answered too is already back.
  for (const { ticket, afterId } of answer.cards) {
    if (!ticket) continue
    const column = columns.find((item) => item.stateIds.includes(ticket.statusId))
    if (!column) return null
    const above = afterId === null ? -1 : column.tickets.findIndex((card) => card.id === afterId)
    if (afterId !== null && above < 0) return null
    column.tickets.splice(above + 1, 0, ticket)
  }
  return { ...board, columns: columns.map((column) => ({ ...column, ticketCount: column.tickets.length })) }
}

/** Changed Tickets waiting for their cards, one queue per Project: two reads of one card never cross each other. */
const queues = new WeakMap<QueryClient, Map<string, { ids: Set<string>; running: boolean }>>()

export function applyBoardChanges(queryClient: QueryClient, projectId: string, ids: readonly string[]): void {
  if (ids.length === 0) return
  const projects = queues.get(queryClient) ?? new Map<string, { ids: Set<string>; running: boolean }>()
  queues.set(queryClient, projects)
  const queue = projects.get(projectId) ?? { ids: new Set<string>(), running: false }
  projects.set(projectId, queue)
  for (const id of ids) queue.ids.add(id)
  if (queue.running) return
  queue.running = true
  void (async () => {
    while (queue.ids.size > 0) {
      const next = [...queue.ids]
      queue.ids.clear()
      // A read of the whole Board covers what has queued up meanwhile too.
      if (!(await applyOnce(queryClient, projectId, next))) queue.ids.clear()
    }
    queue.running = false
  })()
}

/** Whether the cards went into the Board; otherwise the whole Board has been asked for. */
async function applyOnce(queryClient: QueryClient, projectId: string, ids: readonly string[]): Promise<boolean> {
  const queryKey = queryKeys.projectBoard(projectId)
  const find = () => queryClient.getQueryCache().find<ProjectBoard>({ queryKey, exact: true })
  const query = find()
  // A card move on screen holds Board reads back; it reads the Board itself when it is over.
  const held = () => boardHeld(projectId)
  const whole = () => {
    if (!held()) void readAgain(queryClient, queryKey)
    return false
  }
  // Only a Board that is on screen and current takes cards: otherwise a read that is due would be taken for done.
  const current = () => query !== undefined && find() === query && query.getObserversCount() > 0 && !query.state.isInvalidated && query.state.fetchStatus === 'idle' && !held()
  if (!current() || !query?.state.data) return whole()
  const { data, dataUpdateCount } = query.state
  // Whatever goes wrong on the way, the Board must not be left behind: it is read whole.
  try {
    const asked = withHeld(data, ids)
    if (asked.length > MOST) return whole()
    const answer = await api.getProjectBoardCards(projectId, asked)
    // Anything that wrote the Board meanwhile (a whole read, a card move) may be newer than this answer, or undo it.
    if (!current() || query.state.dataUpdateCount !== dataUpdateCount) return whole()
    const board = withBoardCards(data, answer)
    if (!board) return whole()
    queryClient.setQueryData(queryKey, board)
  } catch {
    return whole()
  }
  return true
}

/**
 * After this tab's own write of one Ticket's fields or place was answered (PFI-325): everything `refreshTicket` reads, but of
 * the Board only the cards, with the same fall back to the whole Board as for a teammate's change. A change of
 * dependencies, Mirrors, the Project or a decomposition uses `refreshTicket`.
 */
export function refreshTicketCard(queryClient: QueryClient, ticketId: string, projectId: string): Promise<unknown> {
  const rest = refreshTicketChanges(queryClient, projectId, [{ ticketId }], undefined, { board: false, onlyListed: true })
  // The Board is read from now on: the feed's echo of this write leaves it alone (ownWrites.ts).
  markOwnRefresh(queryClient, [queryKeys.projectBoard(projectId)])
  applyBoardChanges(queryClient, projectId, [ticketId])
  return rest
}
