import { useRef, useState, type DragEvent } from 'react'
import type { BoardTicket, MirrorCard, WorkflowState } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import { isSamePlace, placementAt, slotFromY } from './boardMoves'
import { TICKET_DRAG_TYPE } from './TicketCard'
import { BoardCard, type CardActions } from './BoardCard'
import { PinnedHead, ShowMore } from './CapEnd'
import { CAP_BOARD, CAP_STEP, cut, type RenderCaps } from './renderCap'
import { TriCheck } from './TriCheck'
import type { ColumnModel } from './viewModel'
import { ColumnMenu } from './workflowUi'
import { MIRROR_DRAG_TYPE, MirrorCards, mirrorGroup, type MirrorMoves } from './MirrorCards'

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
  onOpenRef,
  actions,
  caps,
  movedId = null,
  moveChoices,
  canMoveToTop,
  onSetWip,
  picked,
  onPickMany,
  mirrorColumns = [],
  mirrorMoves,
  draggingMirror = null,
  dropBlocked = null,
}: {
  column: ColumnModel
  states: Map<string, WorkflowState>
  selectedId: string | null
  moving: Set<string>
  canEdit: boolean
  /** Whether a card may be dropped here at all (State and Sprint columns). */
  canDrop: boolean
  /** Why the card being dragged cannot go to this column's State (M43), or null. */
  dropBlocked?: string | null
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
  actions: CardActions
  caps: RenderCaps
  /** A card just moved by keyboard or menu, which is drawn wherever it landed. */
  movedId?: string | null
  /** Opens a parent shown as context. */
  onOpenRef: (ticketId: string) => void
  moveChoices: Array<{ id: string; name: string }>
  /** False when moving this card to the top would change nothing. */
  canMoveToTop: (ticket: BoardTicket) => boolean
  onSetWip: (stateId: string, limit: number | null) => Promise<'saved' | 'lost' | 'failed'>
  /** The Tickets chosen for a bulk archive/trash. Only Completed and Canceled cards can be chosen. */
  picked?: Set<string>
  /** Chooses or releases several cards at once (the column's own check). */
  onPickMany?: (ticketIds: string[], on: boolean) => void
  /** The State columns a Mirror card of this Board may be placed in. */
  mirrorColumns?: Array<{ id: string; name: string }>
  /** Placing Mirror cards; absent where Mirrors are not shown (a View not grouped by State). */
  mirrorMoves?: MirrorMoves
  /** The Mirror card being dragged on this Board, from any column. */
  draggingMirror?: MirrorCard | null
}) {
  const { t, num } = useI18n()
  const [over, setOver] = useState(false)
  const [slot, setSlot] = useState<number | null>(null)
  const dropRef = useRef<HTMLDivElement>(null)
  const isTicketDrag = (event: DragEvent) => event.dataTransfer.types.includes(TICKET_DRAG_TYPE)
  const mirrors = column.mirrors ?? []
  // A Mirror dragged here keeps its State when the column holds it already, and otherwise takes the column's State.
  const mirrorTarget = draggingMirror && column.stateId !== null ? (column.stateIds.includes(draggingMirror.placementStatusId) ? draggingMirror.placementStatusId : column.stateId) : null
  const mirrorDrop = mirrorMoves !== undefined && draggingMirror !== null && draggingMirror.canPlace && mirrorTarget !== null
  const isMirrorDrag = (event: DragEvent) => mirrorDrop && event.dataTransfer.types.includes(MIRROR_DRAG_TYPE)
  const mirrorIds = mirrorTarget ? mirrorGroup(mirrors, mirrorTarget) : []
  const draggedIds = draggingId ? groupIds(draggingId) : []
  const interactive = canEdit && canDrop && !dropBlocked
  const warn = column.wipLimit !== null && column.total > column.wipLimit
  // The cards of this column that can be chosen (Completed or Canceled), and how many of them are.
  const pickable = picked && onPickMany ? column.tickets.filter((ticket) => isFinished(states.get(ticket.statusId))) : []
  const pickedCount = pickable.filter((ticket) => picked?.has(ticket.id)).length

  function slotAt(event: DragEvent, ids: string[]): number {
    // The card drawn apart below the button has no place of its own here; the others are the first of the column, so a
    // place among them is a place in the whole column (below the last one is before the first that is not drawn).
    const cards = Array.from(dropRef.current?.querySelectorAll<HTMLElement>('[data-ticket-id]:not([data-pinned] *)') ?? []).filter((card) => ids.includes(card.dataset.ticketId ?? ''))
    return slotFromY(cards.map((card) => card.getBoundingClientRect()), event.clientY)
  }

  /** Where among the Mirror cards of the target State the pointer is; they always sit after the real cards. */
  function mirrorSlotAt(event: DragEvent): number {
    const cards = Array.from(dropRef.current?.querySelectorAll<HTMLElement>('[data-mirror-ticket-id]') ?? []).filter((card) => card.dataset.mirrorStatusId === mirrorTarget)
    return slotFromY(cards.map((card) => card.getBoundingClientRect()), event.clientY)
  }

  function dropMirror(event: DragEvent) {
    const card = draggingMirror
    if (!card || !mirrorTarget || !mirrorMoves || event.dataTransfer.getData(MIRROR_DRAG_TYPE) !== card.ticket.id) return
    const at = mirrorSlotAt(event)
    const sameState = mirrorTarget === card.placementStatusId
    if (sameState && isSamePlace(mirrorIds, at, card.ticket.id)) return
    mirrorMoves.place(card, sameState ? undefined : mirrorTarget, placementAt(mirrorIds, at, card.ticket.id))
  }

  const order = column.rows.flatMap((row) => (row.kind === 'ticket' ? [row.ticket.id] : []))
  const { shown, pinned } = cut(order, caps.capOf(column.id, CAP_BOARD), [draggingId, caps.focused, movedId, selectedId])
  const drawnRows: ColumnModel['rows'] = []
  let pinnedRow: ColumnModel['rows'][number] | null = null
  let count = 0
  let parents: ColumnModel['rows'] = []
  for (const row of column.rows) {
    // A parent shown as context is drawn only with a card below it.
    if (row.kind !== 'ticket') { parents.push(row); continue }
    if (count < shown) drawnRows.push(...parents, row)
    else if (count === pinned) pinnedRow = row
    parents = []
    count += 1
  }
  drawnRows.push(...(count <= shown ? parents : []))
  const drawnDragged = draggedIds.filter((id) => order.indexOf(id) < shown).length
  const mirrorKey = `${column.id}:mirrors`
  const mirrorCut = cut(mirrors.map((card) => card.ticket.id), caps.capOf(mirrorKey, CAP_BOARD), [draggingMirror?.ticket.id])

  function card(row: Extract<ColumnModel['rows'][number], { kind: 'ticket' }>, apart = false) {
    const ticket = row.ticket
    const at = draggedIds.indexOf(ticket.id)
    const line = !apart && slot !== null && at !== -1
    const before = line && slot === at
    const after = line && slot === drawnDragged && at === drawnDragged - 1
    // One element under one key whether it stands in the column or apart, so a card that is pushed past the end while it
    // is dragged or focused is not mounted anew.
    return (
      <div key={ticket.id} className={['card-slot', row.nested && !apart ? 'nested' : '', before ? 'slot-before' : '', after ? 'slot-after' : ''].filter(Boolean).join(' ')} data-pinned={apart || undefined}>
        {apart ? <PinnedHead at={order.indexOf(ticket.id)} total={order.length} onUpTo={() => caps.upTo(column.id, CAP_BOARD, order, order.indexOf(ticket.id))} /> : null}
        <BoardCard
          ticket={ticket}
          columnId={column.id}
          at={order.indexOf(ticket.id)}
          of={order.length}
          actions={actions}
          state={states.get(ticket.statusId)}
          selected={selectedId === ticket.id}
          moving={moving.has(ticket.id)}
          draggable={canEdit && canDrop}
          showSprint={showSprint}
          showState={showState}
          moveChoices={canEdit && canDrop ? moveChoices : undefined}
          canMoveTop={canEdit && canDrop && canMoveToTop(ticket)}
          picked={picked && isFinished(states.get(ticket.statusId)) ? picked.has(ticket.id) : undefined}
        />
      </div>
    )
  }

  function leave() {
    setOver(false)
    setSlot(null)
  }

  return (
    <section
      className={over ? 'board-col drop-over' : dropBlocked && dragging ? 'board-col drop-blocked' : 'board-col'}
      aria-label={column.name}
      data-column-id={column.id}
      onDragEnter={(event) => {
        if ((interactive && isTicketDrag(event)) || isMirrorDrag(event)) setOver(true)
      }}
      onDragOver={(event) => {
        if (isMirrorDrag(event)) {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          if (!over) setOver(true)
          const next = mirrorSlotAt(event)
          if (next !== slot) setSlot(next)
          return
        }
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
        if (isMirrorDrag(event)) {
          leave()
          dropMirror(event)
          return
        }
        const [ticketId] = event.dataTransfer.getData(TICKET_DRAG_TYPE).split(':')
        const ids = ticketId ? groupIds(ticketId) : []
        const target = canReorder && (ids.length > 0 || !column.hierarchical) ? slotAt(event, ids) : null
        leave()
        if (!interactive || !ticketId) return
        onDropTicket(ticketId, target, ids)
      }}
    >
      {/* The name, the count and the two buttons stay in view while a long column scrolls under them. */}
      <div className="board-col-head">
      <h2>
        {pickable.length > 0 && onPickMany ? (
          <label className="col-pick">
            <TriCheck label={t('work.board.pickColumn', { name: column.name })} ids={pickable.map((ticket) => ticket.id)} selection={picked ?? new Set()} onSelect={onPickMany} />
            {pickedCount > 0 ? <span>{t('work.board.pickedOf', { picked: pickedCount, total: pickable.length })}</span> : null}
          </label>
        ) : null}
        <span className={`state-dot ${(column.category ?? 'none').toLowerCase()}`} aria-hidden="true" />
        <span className="board-col-name">{column.name}</span>
        <span className="board-count" aria-label={num(column.tickets.length)}>{num(column.tickets.length)}</span>
        {(column.mirrors?.length ?? 0) > 0 ? <span className="board-count mirror-count">{t('work.mirror.count', { count: column.mirrors?.length ?? 0 })}</span> : null}
        {column.wipLimit !== null ? (
          <span className={warn ? 'wip-badge over' : 'wip-badge'} title={t('work.wip.help')}>
            {warn ? `${t('work.wip.over')} · ` : ''}{t('work.wip.label', { count: column.total, limit: column.wipLimit })}
          </span>
        ) : null}
        {columnMenu && column.stateId ? (
          <ColumnMenu projectId={projectId} stateId={column.stateId} name={column.name} wipLimit={column.wipLimit} canManage={canSetWip} onSetWip={(limit) => onSetWip(column.stateId ?? '', limit)} />
        ) : null}
      </h2>
      {showCreate ? (
        <button type="button" className="quick-add-trigger" onClick={onCreate}>
          <span aria-hidden="true">+</span> <span className="quick-add-label">{t('work.addTicket')}</span>
        </button>
      ) : null}
      </div>
      {dropBlocked && dragging ? <p className="column-blocked" role="note">{dropBlocked}</p> : null}
      <div className="column-drop" ref={dropRef}>
        {column.tickets.length === 0 && (column.mirrors?.length ?? 0) === 0 ? (
          <p className={(dragging && interactive) || mirrorDrop ? 'column-empty is-target' : 'column-empty'}>
            {(dragging && interactive) || mirrorDrop ? t('work.board.dropHere') : t('work.board.columnEmpty')}
          </p>
        ) : null}
        {drawnRows.map((row) => {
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
          return card(row)
        }).concat(
          shown < order.length ? [<ShowMore key="more" shown={shown} total={order.length} onMore={() => caps.more(column.id, CAP_BOARD, order)} onSeen={() => caps.grow(column.id, CAP_BOARD)} />] : [],
          pinnedRow?.kind === 'ticket' ? [card(pinnedRow, true)] : [],
        )}
        {mirrors.length > 0 && mirrorMoves ? <MirrorCards cards={mirrors.slice(0, mirrorCut.shown)} columns={mirrorColumns} moves={mirrorMoves} slot={mirrorDrop ? slot : null} group={mirrorIds} onOpen={(id) => onOpenRef(id)} /> : null}
        {mirrorMoves && mirrorCut.shown < mirrors.length ? <ShowMore shown={mirrorCut.shown} total={mirrors.length} onMore={() => caps.set(mirrorKey, mirrorCut.shown + CAP_STEP)} onSeen={() => caps.set(mirrorKey, mirrorCut.shown + CAP_STEP)} /> : null}
      </div>
    </section>
  )
}

function isFinished(state: WorkflowState | undefined): boolean {
  return state?.category === 'DONE' || state?.category === 'CANCELED'
}
