import { useInfiniteQuery } from '@tanstack/react-query'
import type { Ticket } from '@penfii/contracts'
import { Button } from '../../design/ui'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { lostRead } from '../../ui/QueryError'
import { useHistoryAddress } from '../history/historyAddress'
import { workQueries } from './queries'
import { revisionSummary } from './revisionText'

/**
 * History lists the saved versions (revisions), newest first. A row opens the history window, where a version is
 * compared with the one before it and fields can be put back (PFI-349).
 */
export function HistoryTab({ ticket }: { ticket: Ticket }) {
  const { t, locale } = useI18n()
  const history = useInfiniteQuery(workQueries.history(ticket.id))
  const window_ = useHistoryAddress()
  if (history.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(history) || !history.data) {
    return (
      <p className="hint" role="alert">
        {t('work.history.loadError')} <Button variant="ghost" onClick={() => void history.refetch()}>{t('query.retry')}</Button>
      </p>
    )
  }
  const items = history.data.pages.flatMap((page) => page.items)
  if (items.length === 0) return <p className="hint">{t('work.history.empty')}</p>
  // After a backup was restored the Ticket's revision is ahead of its history until the next edit: "current" is the newest
  // row at or below it.
  const current = items.find((revision) => revision.revisionNo <= ticket.revisionNo)?.revisionNo
  return (
    <div className="history">
      <p className="hint">{t('work.history.lead')}</p>
      <Button variant="secondary" data-history-open onClick={() => window_.open()}>{t('work.history.openWindow')}</Button>
      <ol className="history-list">
        {items.map((revision) => (
          <li key={revision.revisionNo} className="history-item">
            <div className="history-row">
              <strong className="history-version">{t('work.history.version', { revision: String(revision.revisionNo) })}</strong>
              {revision.revisionNo === current ? <span className="current-chip">{t('work.history.current')}</span> : null}
              <span className="history-summary">{revisionSummary(revision, t)}</span>
              <small className="history-meta">
                {revision.actorName ?? t('work.actor.unknown')}
                {revision.via ? ` ${t('work.activity.via', { client: revision.via })}` : ''} · {formatMessageTime(revision.recordedAt, locale)}
              </small>
              <Button variant="ghost" aria-label={t('work.history.openVersion', { revision: String(revision.revisionNo) })} onClick={() => window_.open(String(revision.revisionNo))}>{t('work.history.open')}</Button>
            </div>
          </li>
        ))}
      </ol>
      {history.hasNextPage ? (
        <Button variant="secondary" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
          {history.isFetchingNextPage ? t('loading') : t('work.history.more')}
        </Button>
      ) : null}
    </div>
  )
}
