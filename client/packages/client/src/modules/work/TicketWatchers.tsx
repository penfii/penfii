import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import type { ProjectMember } from '@penfii/contracts'
import { noAnswer } from '../../ui/lostAnswer'

/**
 * Who follows the Ticket. Anyone who can read it sees the list; a Project editor adds and removes people. A person
 * who refused notices is never listed, and removing someone does not make them refuse.
 */
export function TicketWatchers({ ticketId, members }: { ticketId: string; members: ProjectMember[] }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const watchers = useQuery(queries.ticketWatchers(ticketId))
  const [pick, setPick] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)
  const data = watchers.data
  if (!data) return null
  const listed = new Set(data.watchers.map((watcher) => watcher.userId))
  const candidates = members.filter((member) => !listed.has(member.userId))

  async function change(run: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await run()
      setPick('')
      await queryClient.invalidateQueries({ queryKey: queryKeys.ticketWatchers(ticketId) })
    } catch (cause) {
      setError(isApiError(cause) && cause.code === 'watcher_not_addable' ? 'work.watchers.error.watcher_not_addable' : noAnswer(cause) ? 'lost.done' : 'work.watchers.error.generic')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ticket-watchers" aria-labelledby={`watchers-${ticketId}`}>
      <h3 id={`watchers-${ticketId}`}>{t('work.watchers.title')}</h3>
      {data.watchers.length === 0 ? <p className="hint">{t('work.watchers.empty')}</p> : (
        <ul>
          {data.watchers.map((watcher) => (
            <li key={watcher.userId}>
              <span>{watcher.displayName}</span> <span className="hint">{t(`work.watchers.mode.${watcher.mode}` as MessageKey)}</span>
              {data.canManage ? <Button variant="ghost" disabled={busy} aria-label={t('work.watchers.remove', { name: watcher.displayName })} onClick={() => void change(() => api.removeTicketWatcher(ticketId, watcher.userId))}>{t('work.watchers.removeLabel')}</Button> : null}
            </li>
          ))}
        </ul>
      )}
      {data.canManage ? (
        <div className="watcher-add">
          <select aria-label={t('work.watchers.add')} value={pick} disabled={busy} onChange={(event) => setPick(event.target.value)}>
            <option value="">{t('work.watchers.addNone')}</option>
            {candidates.map((member) => <option key={member.userId} value={member.userId}>{member.displayName}</option>)}
          </select>
          <Button variant="secondary" disabled={busy || pick === ''} onClick={() => void change(() => api.addTicketWatcher(ticketId, pick))}>{t('work.watchers.addButton')}</Button>
        </div>
      ) : null}
      {error ? <p className="form-error" role="alert">{t(error)}</p> : null}
      {data.canManage ? <p className="field-hint">{t('work.watchers.hint')}</p> : null}
    </section>
  )
}
