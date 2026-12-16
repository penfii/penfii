import './mirror.css'
import type { ProjectBoard } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'

/**
 * The Mirror cards of a Project's Board, as rows under its List. A row is the source Ticket as the viewer reads it,
 * with the Mirror badge, its source Project and source status, and apart from that the column it is placed in on this
 * Board. The rows are not the Project's Tickets: no count, filter, selection or bulk action of the List includes them,
 * and the server leaves out every Mirror whose source the viewer cannot read.
 */
export function MirrorRows({ board, onOpen }: { board: ProjectBoard; onOpen: (ticketId: string) => void }) {
  const { t } = useI18n()
  const rows = board.columns.flatMap((column) => (column.mirrors ?? []).map((card) => ({ card, column: column.name })))
  if (rows.length === 0) return null
  return (
    <section className="mirror-rows" aria-label={t('work.mirror.listTitle')}>
      <h3>
        {t('work.mirror.listTitle')} <small>{t('work.mirror.listNote')}</small>
      </h3>
      <ul>
        {rows.map(({ card, column }) => (
          <li key={card.mirrorId}>
            <article className="mirror-row" aria-label={t('work.mirror.cardLabel', { key: card.ticket.key })} data-mirror-id={card.mirrorId}>
              <button type="button" className="card-open" onClick={() => onOpen(card.ticket.id)}>
                <small className="ticket-key">{card.ticket.key}</small>
                <span className="card-title">{card.ticket.title}</span>
              </button>
              <span className="mirror-badge">{t('work.mirror.badge')}</span>
              <span>{card.sourceProject.name}</span>
              <span>{t('work.mirror.sourceStatusShort', { status: card.sourceStatus.name })}</span>
              <span>{t('work.mirror.placedIn', { column })}</span>
            </article>
          </li>
        ))}
      </ul>
    </section>
  )
}
