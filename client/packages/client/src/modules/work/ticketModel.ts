import type { BoardTicket, ChildSummary, HierarchyKind, ProjectBoard, TicketField } from '@penfii/contracts'

export const TICKET_MARKDOWN_MAX_BYTES = 512 * 1024
/** Whether a Markdown text is within a server limit of `max` UTF-8 bytes (default: a Ticket description or comment). */
export const markdownFits = (markdown: string, max = TICKET_MARKDOWN_MAX_BYTES) => new TextEncoder().encode(markdown).length <= max

export const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const
export type Priority = (typeof PRIORITIES)[number]

export function isPriority(value: string | null): value is Priority {
  return PRIORITIES.some((item) => item === value)
}

/** The kind a child of this kind has. Subtasks have no children. */
export function childKind(kind: HierarchyKind): HierarchyKind | null {
  if (kind === 'EPIC') return 'TASK'
  if (kind === 'TASK') return 'SUBTASK'
  return null
}

/** The kind a parent of this kind must have. Epics have no parent. */
export function parentKind(kind: HierarchyKind): HierarchyKind | null {
  if (kind === 'SUBTASK') return 'TASK'
  if (kind === 'TASK') return 'EPIC'
  return null
}

/** Children that are neither Completed nor Canceled: what the Task or Epic still has open (the same meaning as the server's check). */
export function openChildCount(summary: ChildSummary): number {
  return Math.max(summary.total - summary.done - summary.canceled, 0)
}

export function progressPercent(summary: ChildSummary): number {
  const counted = summary.total - summary.canceled
  if (counted <= 0) return 0
  return Math.round((summary.done / counted) * 100)
}

/**
 * Tickets a ticket of `kind` may sit under. A Task goes under an Epic; a Subtask goes under a
 * Task in the same channel. `selfId` leaves out the ticket being edited.
 */
export function parentCandidates(kind: HierarchyKind, channelId: string | null, selfId: string | null, board: ProjectBoard): BoardTicket[] {
  const wanted = parentKind(kind)
  if (!wanted) return []
  return board.columns
    .flatMap((column) => column.tickets)
    .filter((item) => item.hierarchyKind === wanted && item.id !== selfId)
    .filter((item) => kind !== 'SUBTASK' || item.channelId === channelId)
}

export function eligibleParents(ticket: BoardTicket, board: ProjectBoard): BoardTicket[] {
  return parentCandidates(ticket.hierarchyKind, ticket.channelId, ticket.id, board)
}

export function allTickets(board: ProjectBoard): BoardTicket[] {
  return board.columns.flatMap((column) => column.tickets)
}

export function isOverdue(dueOn: string | null, categoryDone: boolean, today = new Date()): boolean {
  if (!dueOn || categoryDone) return false
  const key = `${String(today.getFullYear())}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  return dueOn < key
}

export function formatDue(dueOn: string, locale: string): string {
  const [year, month, day] = dueOn.split('-').map(Number)
  if (!year || !month || !day) return dueOn
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(new Date(year, month - 1, day))
}

const FIELD_ORDER: TicketField[] = ['title', 'description', 'status', 'type', 'priority', 'assignee', 'dueOn', 'labels', 'parent', 'estimate', 'schedule']

export function sortFields(fields: TicketField[]): TicketField[] {
  return [...fields].sort((a, b) => FIELD_ORDER.indexOf(a) - FIELD_ORDER.indexOf(b))
}

export function errorCode(cause: unknown): string {
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : ''
}

export function errorDetails(cause: unknown): Record<string, unknown> {
  if (cause instanceof Error && 'details' in cause && cause.details && typeof cause.details === 'object') {
    return cause.details as Record<string, unknown>
  }
  return {}
}
