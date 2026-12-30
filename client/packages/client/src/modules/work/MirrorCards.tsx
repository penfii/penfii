import { ChosenSelect } from '../../design/ChosenSelect'
import './mirror.css'
import { useState, type DragEvent, type KeyboardEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import type { MirrorCard, MovePlacement } from '@penfii/contracts'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { api } from '../../api'
import { placementForStep } from './boardMoves'
import { refreshOwn } from '../../data/ownWrites'
import { noAnswer } from '../../ui/lostAnswer'

/** The drag data of a Mirror card: its source Ticket id. Not a Ticket drag, so no real column takes it as a status change. */
export const MIRROR_DRAG_TYPE = 'application/x-penfii-mirror'

/** The other Mirror cards a Mirror is ordered against: those placed in the same State of its column. */
export function mirrorGroup(cards: MirrorCard[], statusId: string): string[] {
  return cards.filter((card) => card.placementStatusId === statusId).map((card) => card.ticket.id)
}

export type MirrorMoves = {
  busy: string | null
  /** Places the card: another State (`statusId`), another place among the Mirrors (`placement`), or both. */
  place: (card: MirrorCard, statusId: string | undefined, placement: MovePlacement | undefined) => void
  remove: (card: MirrorCard) => void
}

/**
 * Moves of the Mirror cards of one Board. Each is a placement of that card only (never the source's status or another
 * Mirror), sent with the card's version, and the Board is read again afterwards.
 */
export function useMirrorMoves(projectId: string): MirrorMoves {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState<string | null>(null)

  async function run(card: MirrorCard, action: () => Promise<unknown>) {
    if (busy) return
    setBusy(card.mirrorId)
    let failed: 'lost.done' | 'work.mirror.error.generic' | null = null
    try {
      await action()
    } catch (cause) {
      failed = noAnswer(cause) ? 'lost.done' : 'work.mirror.error.generic'
    } finally {
      await refreshOwn(queryClient, [queryKeys.projectBoard(projectId)])
      // The refusal is said in the update where the card's column select goes back to its saved value, not before it.
      if (failed) notify({ message: t(failed) })
      setBusy(null)
    }
  }

  return {
    busy,
    place: (card, statusId, placement) =>
      void run(card, () => api.placeTicketMirror(card.ticket.id, card.mirrorId, { ...(statusId ? { statusId } : {}), ...(placement ? { placement } : {}), expectedVersion: card.version }, newIdempotencyKey())),
    remove: (card) => void run(card, () => api.removeTicketMirror(card.ticket.id, card.mirrorId, newIdempotencyKey())),
  }
}

/**
 * The Mirror cards of one Board column, after its real cards. A card is the source Ticket shown here: it carries the
 * Mirror badge, its source Project and source status, and is placed on this Board on its own. It is never counted.
 * An editor drags it to another column or another place among the Mirror cards, or moves it from the keyboard
 * (Alt+←/→ a column, Alt+↑/↓ a place) or with the column list.
 */
export function MirrorCards({ cards, columns, moves, slot, group, onOpen }: {
  cards: MirrorCard[]
  columns: Array<{ id: string; name: string }>
  moves: MirrorMoves
  /** Where a Mirror being dragged over this column would go: 0 is before the first card of `group`. */
  slot: number | null
  /** The Mirror cards (Ticket ids) a dragged Mirror is placed among in this column. */
  group: string[]
  onOpen: (ticketId: string) => void
}) {
  const { t } = useI18n()
  const { busy } = moves

  function onDragStart(event: DragEvent<HTMLElement>, card: MirrorCard) {
    event.dataTransfer.setData(MIRROR_DRAG_TYPE, card.ticket.id)
    event.dataTransfer.effectAllowed = 'move'
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, card: MirrorCard) {
    if (!card.canPlace || !event.altKey || busy) return
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const placement = placementForStep(mirrorGroup(cards, card.placementStatusId), card.ticket.id, event.key === 'ArrowUp' ? -1 : 1)
      if (placement) moves.place(card, undefined, placement)
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const at = columns.findIndex((column) => column.id === card.placementStatusId)
      const next = columns[at + (event.key === 'ArrowLeft' ? -1 : 1)]
      if (at !== -1 && next) moves.place(card, next.id, undefined)
    }
  }

  return (
    <>
      {cards.map((card) => {
        const at = group.indexOf(card.ticket.id)
        const marker = slot !== null && at !== -1 ? (slot === at ? 'slot-before' : slot === group.length && at === group.length - 1 ? 'slot-after' : '') : ''
        return (
          <div key={card.mirrorId} className={['card-slot', 'mirror-slot', marker].filter(Boolean).join(' ')} data-mirror-id={card.mirrorId} data-mirror-ticket-id={card.ticket.id} data-mirror-status-id={card.placementStatusId}>
            <article
              className="ticket-card mirror-card"
              aria-label={t('work.mirror.cardLabel', { key: card.ticket.key })}
              aria-busy={busy === card.mirrorId}
              draggable={card.canPlace && busy === null}
              onDragStart={(event) => onDragStart(event, card)}
            >
              <button
                type="button"
                className="card-open"
                aria-keyshortcuts={card.canPlace ? 'Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown' : undefined}
                onClick={() => onOpen(card.ticket.id)}
                onKeyDown={(event) => onKeyDown(event, card)}
              >
                <small className="ticket-key">{card.ticket.key}</small>
                <span className="card-title">{card.ticket.title}</span>
              </button>
              <div className="mirror-meta">
                <span className="mirror-badge">{t('work.mirror.badge')}</span>
                <span>{card.sourceProject.name}</span>
                <span>{t('work.mirror.sourceStatusShort', { status: card.sourceStatus.name })}</span>
              </div>
              {card.canPlace || card.canRemove ? (
                <div className="mirror-actions">
                  {card.canPlace ? (
                    <ChosenSelect aria-label={t('work.mirror.moveTo')} value={card.placementStatusId} disabled={busy !== null} holdChosen onChoose={(statusId) => moves.place(card, statusId, undefined)}>
                      {columns.map((column) => <option key={column.id} value={column.id}>{column.name}</option>)}
                    </ChosenSelect>
                  ) : null}
                  {card.canRemove ? <button type="button" className="link-button" disabled={busy !== null} onClick={() => moves.remove(card)}>{t('work.mirror.remove')}</button> : null}
                </div>
              ) : null}
            </article>
          </div>
        )
      })}
    </>
  )
}
