import { useRef, useState } from 'react'
import { Link } from 'react-router'
import type { RecentVisitRetention } from '@penfii/contracts'
import { api } from '../../api'
import { Button, useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import '../../pages/settingsActions.css'
import { useClearVisits } from './useClearVisits'
import { useRecentSettings } from './useRecentSettings'
import { QueryError, lostRead } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

const RETENTIONS: RecentVisitRetention[] = [7, 30, 90]

/**
 * The person's own choice about their visit history in this Workspace (PFI-149): whether new openings are recorded, how long
 * records are kept, and clearing them. It is saved on the server, so it holds on every device of the account. Turning
 * recording off removes nothing; a shorter retention removes the older records at once, and asks first how many.
 */
export function RecentSettings({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const { settings, change } = useRecentSettings(workspaceId)
  const { clear, dialog: clearDialog } = useClearVisits(workspaceId)
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [failed, setFailed] = useState<false | 'lost.done' | 'recentSettings.saveFailed'>(false)
  const [lengthened, setLengthened] = useState(false)
  /** The number of the latest choice on this page, a retention or clearing: a count read for an earlier one asks nothing any more. */
  const latestChoice = useRef(0)
  const current = settings.data

  function save(body: { enabled?: boolean; retentionDays?: RecentVisitRetention }) {
    setFailed(false)
    change.mutate(body, { onError: (error) => setFailed(noAnswer(error) ? 'lost.done' : 'recentSettings.saveFailed') })
  }

  async function chooseRetention(days: RecentVisitRetention) {
    // A later choice drops the count still being read for this one: no question about a choice that was left (PFI-359).
    const choice = ++latestChoice.current
    if (!current || days === current.retentionDays) return
    setLengthened(false)
    if (days > current.retentionDays) {
      save({ retentionDays: days })
      setLengthened(true)
      return
    }
    let count = 0
    try {
      count = (await api.previewRecentVisitRetention(workspaceId, days)).count
    } catch {
      if (choice === latestChoice.current) setFailed('recentSettings.saveFailed')
      return
    }
    if (choice !== latestChoice.current) return
    const ok = await confirm({
      title: t('recentSettings.shortenTitle'),
      body: count > 0 ? t('recentSettings.shortenBody', { days: String(days), count: count }) : t('recentSettings.shortenBodyNone', { days: String(days) }),
      confirmLabel: t('recentSettings.shortenConfirm'),
    })
    if (ok) save({ retentionDays: days })
  }

  if (settings.isPending) return <div className="page-scroll settings-page"><p className="hint" role="status">{t('loading')}</p></div>
  if (lostRead(settings) || !current) return <div className="page-scroll settings-page"><QueryError query={settings} message={t('recent.error')} /></div>
  // While a change is on its way the control already shows it; a failure puts it back (the cache is only replaced by the answer).
  const enabled = change.isPending && change.variables?.enabled !== undefined ? change.variables.enabled : current.enabled
  const retention = change.isPending && change.variables?.retentionDays !== undefined ? change.variables.retentionDays : current.retentionDays

  return (
    <div className="page-scroll settings-page">
      <header className="page-intro">
        <h1>{t('settings.recent')}</h1>
        <p className="hint">{t('recentSettings.lead')}</p>
      </header>
      <section className="card settings-card">
        <label className="radio-row">
          <input type="checkbox" role="switch" checked={enabled} disabled={change.isPending} onChange={(event) => save({ enabled: event.target.checked })} />
          {t('recentSettings.enabled')}
        </label>
        <p className="hint">{t('recentSettings.enabledHint')}</p>
        <fieldset disabled={change.isPending}>
          <legend>{t('recentSettings.retention')}</legend>
          {RETENTIONS.map((days) => (
            <label key={days} className="radio-row">
              <input type="radio" name="recent-retention" checked={retention === days} onChange={() => void chooseRetention(days)} />
              {t('recentSettings.days', { days: String(days) })}
            </label>
          ))}
          <p className="hint">{lengthened ? t('recentSettings.lengthenHint') : t('recentSettings.retentionHint')}</p>
        </fieldset>
        {failed ? <p className="board-error" role="alert">{t(failed)}</p> : null}
        <p className="hint" aria-live="polite">{t('recentSettings.count', { count: current.count, max: String(current.maxCount) })}</p>
        <div className="row-actions">
          <Link className="btn btn-secondary" to={`/w/${workspaceId}/recent`}>{t('recentSettings.openList')}</Link>
          <Button type="button" variant="danger" onClick={() => { latestChoice.current += 1; void clear() }}>{t('recentSettings.clearAll')}</Button>
        </div>
      </section>
      {clearDialog}
      {confirmDialog}
    </div>
  )
}
