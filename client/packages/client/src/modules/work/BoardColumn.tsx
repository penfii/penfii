import { useRef, useState, type DragEvent } from 'react'
import type { BoardTicket, WorkflowState } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import { slotFromY } from './boardMoves'
import { TICKET_DRAG_TYPE, TicketCard } from './TicketCard'
import { TriCheck } from './TriCheck'
import type { ColumnModel } from './viewModel'
import { ColumnMenu } from './workflowUi'

/**
 * One Board column. The whole column, header to bottom edge, is the drop target, so an empty
 * column is as easy to drop on as a full one. Its width comes from the Board, never from its tickets.
 * While a card is over the column a line shows the slot it will take.
 */
export function BoardColumn({
  column,
  states,
  selectedId,
  moving,
  canEdit,
  canDrop,
  canReorder,
  canSetWip,
  columnMenu = false,
  projectId = '',
  showCreate,
  dragging,
  draggingId,
  groupIds,
  showSprint,
  showState,
  onCreate,
  onDropTicket,
  onOpen,
  onOpenRef,
  onMoveBy,
  moveChoices,
  onMoveTo,
  onReorder,
  moveToTopFor,
  onSetWip,
  picked,
  onPick,
  onPickMany,
}: {
  column: ColumnModel
  states: Map<string, WorkflowState>
  selectedId: string | null
  moving: Set<string>
  canEdit: boolean
  /** Whether a card may be dropped here at all (State and Sprint columns). */
  canDrop: boolean
  /** Whether the place inside the column is meaningful (the View shows the shared order). */
  canReorder: boolean
  canSetWip: boolean
  /** The column is one State: its ⋯ menu (WIP limit, the State in the Workflow) is offered. */
  columnMenu?: boolean
  projectId?: string
  showCreate: boolean
  dragging: boolean
  draggingId: string | null
  /** The cards a drop of this Ticket is positioned against in this column. */
  groupIds: (ticketId: string) => string[]
  showSprint: boolean
  showState: boolean
  onCreate: () => void
  /** `slot` is where in the column the pointer was, or null when the View does not order by hand. */
  onDropTicket: (ticketId: string, slot: number | null, ids: string[]) => void
  onOpen: (ticket: BoardTicket) => void
  /** Opens a parent shown as context. */
  onOpenRef: (ticketId: string) => void
  onMoveBy: (ticket: BoardTicket, step: -1 | 1) => void
  moveChoices: Array<{ id: string; name: string }>
  onMoveTo: (ticket: BoardTicket, columnId: string) => void
  onReorder: (ticket: BoardTicket, step: -1 | 1) => void
  /** Returns null when moving this card to the top would change nothing. */
  moveToTopFor: (ticket: BoardTicket) => (() => void) | null
  onSetWip: (stateId: string, limit: number | null) => Promise<boolean>
  /** The Tickets chosen for a bulk archive/trash. Only Completed and Canceled cards can be chosen. */
  picked?: Set<string>
  onPick?: (ticketId: string) => void
  /** Chooses or releases several cards at once (the column's own check). */
  onPickMany?: (ticketIds: string[], on: boolean) => void
}) {
  const { t } = useI18n()
  const [over, setOver] = useState(false)
  const [slot, setSlot] = useState<number | null>(null)
  const dropRef = useRef<HTMLDivElement>(null)
  const isTicketDrag = (event: DragEvent) => event.dataTransfer.types.includes(TICKET_DRAG_TYPE)
  const draggedIds = draggingId ? groupIds(draggingId) : []
  const interactive = canEdit && canDrop
  const warn = column.wipLimit !== null && column.total > column.wipLimit
  // The cards of this column that can be chosen (Completed or Canceled), and how many of them are.
  const pickable = picked && onPickMany ? column.tickets.filter((ticket) => isFinished(states.get(ticket.statusId))) : []
  const pickedCount = pickable.filter((ticket) => picked?.has(ticket.id)).length

  function slotAt(event: DragEvent, ids: string[]): number {
    const cards = Array.from(dropRef.current?.querySelectorAll<HTMLElement>('[data-ticket-id]') ?? []).filter((card) => ids.includes(card.dataset.ticketId ?? ''))
    return slotFromY(cards.map((card) => card.getBoundingClientRect()), event.clientY)
  }

  function leave() {
    setOver(false)
    setSlot(null)
  }

  return (
    <section
      className={over ? 'board-col drop-over' : 'board-col'}
      aria-label={column.name}
      data-column-id={column.id}
      onDragEnter={(event) => {
        if (interactive && isTicketDrag(event)) setOver(true)
      }}
      onDragOver={(event) => {
        if (!interactive || !isTicketDrag(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        if (!over) setOver(true)
        const next = canReorder && draggedIds.length > 0 ? slotAt(event, draggedIds) : null
        if (next !== slot) setSlot(next)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) leave()
      }}
      onDrop={(event) => {
        event.preventDefault()
        const [ticketId] = event.dataTransfer.getData(TICKET_DRAG_TYPE).split(':')
        const ids = ticketId ? groupIds(ticketId) : []
        const target = canReorder && (ids.length > 0 || !column.hierarchical) ? slotAt(event, ids) : null
        leave()
        if (!interactive || !ticketId) return
        onDropTicket(ticketId, target, ids)
      }}
    >
      <h3>
        {pickable.length > 0 && onPickMany ? (
          <label className="col-pick">
            <TriCheck label={t('work.board.pickColumn', { name: column.name })} ids={pickable.map((ticket) => ticket.id)} selection={picked ?? new Set()} onSelect={onPickMany} />
            {pickedCount > 0 ? <span>{t('work.board.pickedOf', { picked: String(pickedCount), total: String(pickable.length) })}</span> : null}
          </label>
        ) : null}
        <span className={`state-dot ${(column.category ?? 'none').toLowerCase()}`} aria-hidden="true" />
        <span className="board-col-name">{column.name}</span>
        <span className="board-count" aria-label={String(column.tickets.length)}>{column.tickets.length}</span>
        {column.wipLimit !== null ? (
          <span className={warn ? 'wip-badge over' : 'wip-badge'} title={t('work.wip.help')}>
            {warn ? `${t('work.wip.over')} · ` : ''}{t('work.wip.label', { count: String(column.total), limit: String(column.wipLimit) })}
          </span>
        ) : null}
        {columnMenu && column.stateId ? (
          <ColumnMenu projectId={projectId} stateId={column.stateId} name={column.name} wipLimit={column.wipLimit} canManage={canSetWip} onSetWip={(limit) => onSetWip(column.stateId ?? '', limit)} />
        ) : null}
      </h3>
      {showCreate ? (
        <button type="button" className="quick-add-trigger" onClick={onCreate}>
          <span aria-hidden="true">+</span> <span className="quick-add-label">{t('work.addTicket')}</span>
        </button>
      ) : null}
      <div className="column-drop" ref={dropRef}>
        {column.tickets.length === 0 ? (
          <p className={dragging && interactive ? 'column-empty is-target' : 'column-empty'}>
            {dragging && interactive ? t('work.board.dropHere') : t('work.board.columnEmpty')}
          </p>
        ) : null}
        {column.rows.map((row) => {
          if (row.kind === 'context') {
            const parent = row.parent
            return (
              <div key={`context-${row.id}`} className="card-slot context-slot">
                <button type="button" className="context-header" data-context-id={row.id} title={parent.title} onClick={() => onOpenRef(parent.id)}>
                  <span className="context-label">{t('work.board.parentLabel')}</span>
                  <small className="ticket-key">{parent.key}</small>
                  <span className="context-title">{parent.title}</span>
                  {row.stateName ? <span className="context-state">{row.stateName}</span> : null}
                </button>
              </div>
            )
          }
          const ticket = row.ticket
          const at = draggedIds.indexOf(ticket.id)
          return (
            <div
              key={ticket.id}
              className={['card-slot', row.nested ? 'nested' : '', slot !== null && at !== -1 && slot === at ? 'slot-before' : '', slot !== null && at !== -1 && slot === draggedIds.length && at === draggedIds.length - 1 ? 'slot-after' : ''].filter(Boolean).join(' ')}
            >
              <TicketCard
                ticket={ticket}
                state={states.get(ticket.statusId)}
                selected={selectedId === ticket.id}
                moving={moving.has(ticket.id)}
                draggable={canEdit && canDrop}
                showSprint={showSprint}
                showState={showState}
                onOpen={() => onOpen(ticket)}
                onMoveBy={(step) => onMoveBy(ticket, step)}
                moveChoices={canEdit && canDrop ? moveChoices : undefined}
                currentColumnId={column.id}
                onMoveTo={(columnId) => onMoveTo(ticket, columnId)}
                onReorder={(step) => onReorder(ticket, step)}
                onMoveToTop={canEdit && canDrop ? (moveToTopFor(ticket) ?? undefined) : undefined}
                pick={picked && onPick && isFinished(states.get(ticket.statusId)) ? { checked: picked.has(ticket.id), onToggle: () => onPick(ticket.id) } : undefined}
              />
            </div>
          )
        })}
      </div>
    </section>
  )
}

function isFinished(state: WorkflowState | undefined): boolean {
  return state?.category === 'DONE' || state?.category === 'CANCELED'
}
