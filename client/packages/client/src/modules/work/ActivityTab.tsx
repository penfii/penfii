import { useInfiniteQuery } from '@tanstack/react-query'
import type { TicketActivity } from '@penfii/contracts'
import { Button } from '../../design/ui'
import { formatDate, formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { ShortMarkdownView } from '../markdown-editor/ShortField'
import { ChangeLine } from './ChangeLine'
import { PersonAvatar } from '../people/faces'
import { lostRead } from '../../ui/QueryError'
import { workQueries } from './queries'
import { useHistoryAddress } from '../history/historyAddress'


type Translate = ReturnType<typeof useI18n>['t']

function sentence(entry: TicketActivity, t: Translate): string {
  const actor = entry.actorName ?? t('work.actor.unknown')
  switch (entry.activityKind) {
    case 'ticket.created':
      return t('work.activity.created', { actor })
    case 'ticket.commented':
      return t('work.activity.commented', { actor })
    case 'ticket.restored': {
      const source = entry.data.sourceRevision
      return t('work.activity.restored', { actor, revision: typeof source === 'number' ? String(source) : '?' })
    }
    case 'ticket.dependency_added':
    case 'ticket.dependency_removed': {
      const added = entry.activityKind === 'ticket.dependency_added'
      const key = entry.data.predecessorKey
      // The server leaves the key out when the reader cannot read that Ticket.
      if (typeof key !== 'string') return t(added ? 'work.activity.dependency_added_hidden' : 'work.activity.dependency_removed_hidden', { actor })
      return t(added ? 'work.activity.dependency_added' : 'work.activity.dependency_removed', { actor, key })
    }
    case 'ticket.related_added':
    case 'ticket.related_removed': {
      const added = entry.activityKind === 'ticket.related_added'
      const key = entry.data.predecessorKey
      // As with a predecessor: no key when the reader cannot read that Ticket.
      if (typeof key !== 'string') return t(added ? 'work.activity.related_added_hidden' : 'work.activity.related_removed_hidden', { actor })
      return t(added ? 'work.activity.related_added' : 'work.activity.related_removed', { actor, key })
    }
    case 'ticket.sprint_changed': {
      const name = (value: unknown) => (value && typeof value === 'object' && 'name' in value && typeof value.name === 'string' ? value.name : t('work.activity.sprint.none'))
      return t('work.activity.sprint_changed', { actor, from: name(entry.data.from), to: name(entry.data.to) })
    }
    case 'ticket.milestones_changed': {
      const names = (value: unknown) => (Array.isArray(value) ? value.map((item) => (item && typeof item === 'object' && 'name' in item ? String(item.name) : '?')) : [])
      const change = [...names(entry.data.added).map((n) => `+${n}`), ...names(entry.data.removed).map((n) => `−${n}`)].join(' ')
      return t('work.activity.milestones_changed', { actor, change })
    }
    default: {
      if (entry.changes.length === 1) return t(`work.activity.${entry.changes[0].field}`, { actor })
      return t('work.activity.updated', { actor })
    }
  }
}

/**
 * Activity is the plain account of what happened, newest first. It shows the most recent
 * events and loads more on request; the full revision list is in History.
 */
export function ActivityTab({ ticketId }: { ticketId: string }) {
  const { t, locale } = useI18n()
  const activity = useInfiniteQuery(workQueries.activity(ticketId))
  const history = useHistoryAddress()
  if (activity.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(activity) || !activity.data) {
    return (
      <p className="hint" role="alert">
        {t('work.activity.loadError')} <Button variant="ghost" onClick={() => void activity.refetch()}>{t('query.retry')}</Button>
      </p>
    )
  }
  const items = activity.data.pages.flatMap((page) => page.items)
  if (items.length === 0) return <p className="hint">{t('work.activity.empty')}</p>
  return (
    <div className="activity-feed">
      <ol className="activity-list">
        {items.map((entry) => (
          <li key={entry.id} className="activity-item">
            <PersonAvatar userId={entry.actorUserId} name={entry.actorName ?? '?'} initial />
            <div className="activity-body">
              <p className="activity-sentence">
                {sentence(entry, t)}
                {entry.via ? <> <span className="via-chip" title={entry.via}>{t('work.activity.via', { client: entry.via })}</span></> : null}
              </p>
              {entry.changes.map((change) => <ChangeLine key={change.field} change={change} />)}
              {entry.activityKind === 'ticket.status_changed' && typeof entry.data.reason === 'string' && entry.data.reason.trim() !== '' ? (
                <div className="activity-reason" data-activity-reason="">
                  <span className="hint">{t('work.activity.reason')}</span>
                  <ShortMarkdownView source={entry.data.reason} />
                </div>
              ) : null}
              {entry.changes.length > 0 && entry.revisionNo !== null ? (
                <Button variant="ghost" data-history-open onClick={() => history.open(String(entry.revisionNo))}>{t('work.history.viewChange')}</Button>
              ) : null}
              <time dateTime={entry.occurredAt} title={formatDate(locale, { dateStyle: 'short', timeStyle: 'medium' }, new Date(entry.occurredAt))}>
                {formatMessageTime(entry.occurredAt, locale)}
              </time>
            </div>
          </li>
        ))}
      </ol>
      {activity.hasNextPage ? (
        <Button variant="secondary" disabled={activity.isFetchingNextPage} onClick={() => void activity.fetchNextPage()}>
          {activity.isFetchingNextPage ? t('loading') : t('work.activity.more')}
        </Button>
      ) : null}
    </div>
  )
}
