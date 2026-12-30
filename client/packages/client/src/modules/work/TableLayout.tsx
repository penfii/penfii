import type { TableColumn, ViewSortField, WorkflowState } from '@penfii/contracts'
import { PinnedHead, ShowMore } from './CapEnd'
import { CAP_GROUP, CAP_ONE_LIST, cut, useRenderCaps } from './renderCap'
import { TicketLabelChips } from './LabelChip'
import { useI18n } from '../../i18n/I18nProvider'
import { StateMenu } from './StateMenu'
import { formatEstimate } from './planValues'
import { formatDue, isOverdue, isPriority } from './ticketModel'
import { BlockedChip } from './WorkChips'
import { TriCheck } from './TriCheck'
import { FavoriteButton } from '../personal/SavedButtons'
import type { Section, WorkTicket } from './viewModel'
import { PersonAvatar } from '../people/faces'

const SORTABLE: Partial<Record<TableColumn, ViewSortField>> = { TITLE: 'TITLE', PRIORITY: 'PRIORITY', DUE_ON: 'DUE_ON', ESTIMATE: 'ESTIMATE' }

/**
 * The Table layout: the same Tickets as columns of properties, for comparing and for choosing
 * several at once. Selecting is the only way into a bulk change; each cell is a read, and a State
 * is changed from its own menu.
 */
export function TableLayout({
  sections,
  columns,
  sort,
  selectedId,
  selection,
  states,
  busy,
  canEdit,
  onSort,
  onSelect,
  onOpen,
  onState,
  capKey,
}: {
  sections: Section[]
  columns: TableColumn[]
  sort: { field: ViewSortField; dir: 'ASC' | 'DESC' }
  selectedId: string | null
  selection: Set<string>
  states?: WorkflowState[]
  busy: Set<string>
  canEdit: (ticket: WorkTicket) => boolean
  onSort: (field: ViewSortField) => void
  onSelect: (ids: string[], on: boolean) => void
  onOpen: (id: string) => void
  onState: (ticket: WorkTicket, stateId: string) => void
  /** The filter, grouping and sorting the table is in: given, long groups draw their first rows only (PFI-228). */
  capKey?: string
}) {
  const { t, locale, num } = useI18n()
  // Only Tickets the person can edit can be chosen for a change; a read-only table has no checkboxes.
  const all = sections.flatMap((section) => section.tickets).filter(canEdit)
  const selectable = all.length > 0
  const span = columns.length + 1
  const caps = useRenderCaps('table', capKey ?? '')
  const first = sections.length > 1 ? CAP_GROUP : CAP_ONE_LIST
  // The place of every row in the whole table, drawn or not: the head, then each group's title and Tickets.
  const starts: number[] = []
  let rowCount = 1
  for (const section of sections) {
    starts.push(rowCount + 1)
    rowCount += section.tickets.length + (section.title ? 1 : 0)
  }

  function cell(column: TableColumn, ticket: WorkTicket) {
    switch (column) {
      case 'KEY':
        // A plain Task is its key alone, which the cell itself says: one element less on every row (PFI-228, PFI-299).
        return ticket.hierarchyKind === 'TASK' ? ticket.key : (
          <>
            <small className="ticket-key">{ticket.key}</small>
            <span className={`kind-chip kind-${ticket.hierarchyKind.toLowerCase()}`}>{t(`work.kind.${ticket.hierarchyKind}`)}</span>
          </>
        )
      case 'TITLE':
        return (
          <span className="table-title">
            <button type="button" className="table-open" aria-current={ticket.id === selectedId ? 'true' : undefined} aria-label={t('work.board.openTicket', { key: ticket.key })} onClick={() => onOpen(ticket.id)}>
              {ticket.parentId ? <span aria-hidden="true" className="table-nest">↳ </span> : null}
              {ticket.title}
              <BlockedChip ticket={ticket} />
            </button>
            <FavoriteButton workspaceId={ticket.workspaceId} kind="TICKET" targetId={ticket.id} label={ticket.key} className="icon-button table-favorite" />
          </span>
        )
      case 'STATE':
        return <StateMenu ticket={ticket} known={states} disabled={!canEdit(ticket) || busy.has(ticket.id)} onPick={(id) => onState(ticket, id)} />
      case 'ASSIGNEE':
        return ticket.assigneeName ? (
          <span className="ticket-assignee" title={ticket.assigneeName}>
            <PersonAvatar userId={ticket.assigneeId} name={ticket.assigneeName} initial />
            <span>{ticket.assigneeName}</span>
          </span>
        ) : null
      case 'PRIORITY':
        return isPriority(ticket.priority) ? <span className={`priority-chip priority-${ticket.priority.toLowerCase()}`}>{t(`work.priority.${ticket.priority}`)}</span> : null
      case 'LABELS':
        return <TicketLabelChips projectId={ticket.projectId} labels={ticket.labels} />
      case 'PROJECT':
        return ticket.projectName
      case 'CHANNEL':
        return ticket.channelName ? `# ${ticket.channelName}` : null
      case 'SPRINT':
        return ticket.sprint ? <span className="sprint-chip">{ticket.sprint.name}</span> : null
      case 'MILESTONE':
        return ticket.milestones.map((milestone) => (
          <span key={milestone.id} className="label-chip">{milestone.name}</span>
        ))
      case 'PARENT':
        return ticket.parent ? (
          <span title={ticket.parent.title}>
            <small className="ticket-key">{ticket.parent.key}</small>
          </span>
        ) : null
      case 'ESTIMATE':
        return ticket.estimate ? <span className="estimate-chip">{formatEstimate(ticket.estimate)}</span> : null
      case 'DUE_ON':
      default: {
        if (!ticket.dueOn) return null
        const done = ticket.stateCategory === 'DONE' || ticket.stateCategory === 'CANCELED'
        return (
          <time dateTime={ticket.dueOn} className={isOverdue(ticket.dueOn, done) ? 'ticket-due overdue' : 'ticket-due'}>
            {formatDue(ticket.dueOn, locale)}
          </time>
        )
      }
    }
  }

  return (
    <div className="work-table-wrap" onFocus={caps.onFocus}>
      <table className="work-table" aria-rowcount={rowCount}>
        <thead>
          <tr aria-rowindex={1}>
            <th className="table-check">
              {selectable ? <TriCheck label={t('work.table.selectAll')} ids={all.map((ticket) => ticket.id)} selection={selection} onSelect={onSelect} /> : null}
            </th>
            {columns.map((column) => {
              const field = SORTABLE[column]
              const active = field !== undefined && sort.field === field
              return (
                <th key={column} scope="col" aria-sort={active ? (sort.dir === 'ASC' ? 'ascending' : 'descending') : undefined}>
                  {field ? (
                    <button type="button" className="table-sort" onClick={() => onSort(field)}>
                      {t(`view.column.${column}`)}
                      <span aria-hidden="true">{active ? (sort.dir === 'ASC' ? ' ↑' : ' ↓') : ''}</span>
                    </button>
                  ) : (
                    t(`view.column.${column}`)
                  )}
                </th>
              )
            })}
          </tr>
        </thead>
        {sections.map((section, index) => {
          const start = starts[index] ?? 2
          const order = section.tickets.map((ticket) => ticket.id)
          const { shown, pinned } = cut(order, capKey === undefined ? order.length : caps.capOf(section.id, first), [caps.focused, selectedId])
          const apart = pinned === null ? undefined : section.tickets[pinned]
          const renderRow = (ticket: WorkTicket, at: number, isApart = false) => (
              <tr key={ticket.id} data-ticket-id={ticket.id} data-pinned={isApart || undefined} aria-rowindex={start + (section.title ? 1 : 0) + at} className={[ticket.id === selectedId ? 'selected' : '', selection.has(ticket.id) ? 'checked' : ''].filter(Boolean).join(' ')} aria-busy={busy.has(ticket.id)}>
                <td className="table-check">
                  {canEdit(ticket) ? <input type="checkbox" aria-label={t('work.table.select', { key: ticket.key })} checked={selection.has(ticket.id)} onChange={(event) => onSelect([ticket.id], event.target.checked)} /> : null}
                </td>
                {columns.map((column) => (
                  <td key={column} className={`col-${column.toLowerCase()}${column === 'KEY' && ticket.hierarchyKind === 'TASK' ? ' ticket-key' : ''}`}>{cell(column, ticket)}</td>
                ))}
              </tr>
          )
          return (
          <tbody key={section.id}>
            {section.title ? (
              <tr className="table-group" aria-rowindex={start}>
                <th colSpan={span} scope="colgroup">
                  {section.tickets.some(canEdit) ? (
                    <TriCheck label={t('work.table.selectGroup', { title: section.title })} ids={section.tickets.filter(canEdit).map((ticket) => ticket.id)} selection={selection} onSelect={onSelect} />
                  ) : null}{' '}
                  {section.title}
                  {section.hint ? <small className="hint"> · {section.hint}</small> : null}
                  <span className="list-count">{num(section.tickets.length)}</span>
                  {section.tickets.some(canEdit) && section.tickets.filter(canEdit).some((ticket) => selection.has(ticket.id)) ? <small className="hint"> · {t('work.table.partial', { picked: section.tickets.filter((ticket) => selection.has(ticket.id)).length, total: section.tickets.filter(canEdit).length })}</small> : null}
                </th>
              </tr>
            ) : null}
            {section.tickets.slice(0, shown).map((ticket, at) => renderRow(ticket, at))}
            {shown < order.length ? (
              <tr key="more" className="table-more"><td colSpan={span}><ShowMore shown={shown} total={order.length} onMore={() => caps.more(section.id, first, order)} onSeen={() => caps.grow(section.id, first)} /></td></tr>
            ) : null}
            {apart && pinned !== null ? <tr key="apart" className="table-more"><td colSpan={span}><PinnedHead at={pinned} total={order.length} onUpTo={() => caps.upTo(section.id, first, order, pinned)} /></td></tr> : null}
            {apart && pinned !== null ? renderRow(apart, pinned, true) : null}
          </tbody>
          )
        })}
      </table>
    </div>
  )
}
