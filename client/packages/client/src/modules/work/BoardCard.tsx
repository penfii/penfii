import { memo } from 'react'
import type { BoardTicket, WorkflowState } from '@penfii/contracts'
import { TicketCard } from './TicketCard'

/** What a card can be asked to do. One object for the life of the Board, so a card that did not change is not drawn again. */
export type CardActions = {
  open: (ticket: BoardTicket) => void
  moveBy: (ticket: BoardTicket, step: -1 | 1) => void
  moveTo: (ticket: BoardTicket, columnId: string) => void
  reorder: (ticket: BoardTicket, step: -1 | 1) => void
  moveToTop: (columnId: string, ticket: BoardTicket) => void
  pick: (ticketId: string) => void
}

export const BoardCard = memo(function BoardCard({ ticket, columnId, actions, canMoveTop, picked, moveChoices, at, of, ...card }: {
  ticket: BoardTicket
  columnId: string
  actions: CardActions
  state: WorkflowState | undefined
  selected: boolean
  moving: boolean
  draggable: boolean
  showSprint: boolean
  showState: boolean
  canMoveTop: boolean
  at: number
  of: number
  /** Absent where the card cannot be chosen. */
  picked?: boolean
  moveChoices?: Array<{ id: string; name: string }>
}) {
  return (
    <TicketCard
      {...card}
      ticket={ticket}
      place={{ at, of }}
      currentColumnId={columnId}
      moveChoices={moveChoices}
      onOpen={() => actions.open(ticket)}
      onMoveBy={(step) => actions.moveBy(ticket, step)}
      onMoveTo={(target) => actions.moveTo(ticket, target)}
      onReorder={(step) => actions.reorder(ticket, step)}
      onMoveToTop={canMoveTop ? () => actions.moveToTop(columnId, ticket) : undefined}
      pick={picked === undefined ? undefined : { checked: picked, onToggle: () => actions.pick(ticket.id) }}
    />
  )
})
