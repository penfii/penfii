import type { ArchivedSpace, ArchivedTicket, DocTrashRow, TrashedSpace, TrashedTicket } from '@penfii/contracts'

/**
 * The rows of the Workspace's archive and trash screen (PFI-194). Every kind the screen can show is one member of these
 * unions with a builder like the ones here (Docs, PFI-193, are the last one added: the trash only, since a Doc has no archive);
 * the screen, its filters, tabs and row menu are written against the union. What a kind may do is decided where its rows
 * are drawn (`LifecycleRowView`) and run (`SpaceTrashScreen`).
 */
export type RowKind = 'PROJECT' | 'CHANNEL' | 'TICKET' | 'DOC'

export type TrashRow =
  | { kind: 'PROJECT' | 'CHANNEL'; key: string; id: string; space: TrashedSpace }
  | { kind: 'TICKET'; key: string; id: string; ticket: TrashedTicket }
  | { kind: 'DOC'; key: string; id: string; doc: DocTrashRow }

export type ArchiveRow =
  | { kind: 'PROJECT' | 'CHANNEL'; key: string; id: string; space: ArchivedSpace }
  | { kind: 'TICKET'; key: string; id: string; ticket: ArchivedTicket }

export type LifecycleRow = TrashRow | ArchiveRow

export const rowKey = (kind: RowKind, id: string) => `${kind}:${id}`

export const trashRowOfSpace = (space: TrashedSpace): TrashRow => ({ kind: space.kind === 'CHANNEL' ? 'CHANNEL' : 'PROJECT', key: rowKey(space.kind === 'CHANNEL' ? 'CHANNEL' : 'PROJECT', space.id), id: space.id, space })
export const trashRowOfTicket = (ticket: TrashedTicket): TrashRow => ({ kind: 'TICKET', key: rowKey('TICKET', ticket.id), id: ticket.id, ticket })
export const trashRowOfDoc = (doc: DocTrashRow): TrashRow => ({ kind: 'DOC', key: rowKey('DOC', doc.id), id: doc.id, doc })
export const archiveRowOfSpace = (space: ArchivedSpace): ArchiveRow => ({ kind: space.kind === 'CHANNEL' ? 'CHANNEL' : 'PROJECT', key: rowKey(space.kind === 'CHANNEL' ? 'CHANNEL' : 'PROJECT', space.id), id: space.id, space })
export const archiveRowOfTicket = (ticket: ArchivedTicket): ArchiveRow => ({ kind: 'TICKET', key: rowKey('TICKET', ticket.id), id: ticket.id, ticket })

/** The name as the person knows it: a channel with its `#`, a Ticket with its key. */
export function rowLabel(row: LifecycleRow): string {
  if (row.kind === 'DOC') return row.doc.title || '—'
  if (row.kind === 'TICKET') return `${row.ticket.key} ${row.ticket.title}`
  return row.kind === 'CHANNEL' ? `# ${row.space.name}` : row.space.name
}

/** The words that search matches: the name, a Project's prefix, a Ticket's key and title. */
export function rowText(row: LifecycleRow): string {
  if (row.kind === 'DOC') return row.doc.title.toLowerCase()
  if (row.kind === 'TICKET') return `${row.ticket.key} ${row.ticket.title}`.toLowerCase()
  return `${row.space.name} ${row.space.ticketPrefix ?? ''}`.toLowerCase()
}

/** The Project the row belongs to, for the Project filter: a Project is its own. */
export function rowProjectId(row: LifecycleRow): string | null {
  if (row.kind === 'DOC') return row.doc.projectId
  if (row.kind === 'TICKET') return row.ticket.projectId ?? null
  return row.kind === 'PROJECT' ? row.space.id : (row.space.projectId ?? null)
}

export function rowProjectName(row: LifecycleRow): string | null {
  if (row.kind === 'DOC') return null
  if (row.kind === 'TICKET') return row.ticket.projectName ?? null
  return row.kind === 'PROJECT' ? row.space.name : (row.space.projectName ?? null)
}

/** When it went to the trash or the archive, for the sort and the column. */
export function rowAt(row: LifecycleRow): string {
  if (row.kind === 'DOC') return row.doc.trashedAt
  if (row.kind === 'TICKET') return 'trashedAt' in row.ticket ? row.ticket.trashedAt : row.ticket.archivedAt
  return 'trashedAt' in row.space ? row.space.trashedAt : row.space.archivedAt
}

export function rowActor(row: LifecycleRow): string {
  if (row.kind === 'DOC') return row.doc.trashedBy?.name ?? ''
  if (row.kind === 'TICKET') return 'trashedByName' in row.ticket ? (row.ticket.trashedByName ?? '') : (row.ticket.archivedByName ?? '')
  return 'trashedByName' in row.space ? row.space.trashedByName : (row.space.archivedByName ?? '')
}

/** Newest first, or by name: the order of the merged list (the server orders each kind's page the same way). */
export function sortRows<T extends LifecycleRow>(rows: T[], sort: 'recent' | 'name'): T[] {
  return [...rows].sort((a, b) => (sort === 'name' ? rowLabel(a).localeCompare(rowLabel(b)) : Date.parse(rowAt(b)) - Date.parse(rowAt(a)) || a.key.localeCompare(b.key)))
}

/** Where a row's own page is; a Ticket's link opens the page that says it is in the trash or archived. */
export function rowPlace(workspaceId: string, row: LifecycleRow): string {
  if (row.kind === 'DOC') return `/w/${workspaceId}/docs/${row.id}`
  if (row.kind === 'TICKET') return `/w/${workspaceId}/tickets/${row.ticket.key}`
  if (row.kind === 'PROJECT') return `/w/${workspaceId}/projects/${row.id}`
  return row.space.projectId ? `/w/${workspaceId}/projects/${row.space.projectId}/chat/${row.id}` : `/w/${workspaceId}/c/${row.id}`
}
