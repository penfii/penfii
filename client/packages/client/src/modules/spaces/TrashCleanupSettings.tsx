import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { TrashSettings } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog } from '../../design/ui'
import { notify } from '../../design/notices'
import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { purgeKeys, purgeQueries } from './purgeQueries'
import './lifecycle.css'

const MIN_DAYS = 1
const MAX_DAYS = 3650

/** The days as the person typed them: a whole number from 1 to 3650, or null. */
export function parseDays(text: string): number | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null
  const days = Number(text.trim())
  return days >= MIN_DAYS && days <= MAX_DAYS ? days : null
}

/**
 * The Workspace's setting of the automatic clean-up of the Project and channel trash (PFI-195). Off until a Workspace owner or
 * admin turns it on; 30 days when they do. Everyone who sees the screen reads it, only an owner or admin changes it. The save
 * is versioned (a newer one loads the latest values and says so), keeps what was typed on a failure, and, when turning it on
 * or shortening the period would make items due, asks first with the server's counts. Documents and messages are said not to
 * be cleaned up by this setting, and the Tickets' own retention is shown, never changed here.
 */
export function TrashCleanupSettings({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const settings = useQuery(purgeQueries.settings(workspaceId))
  const data = settings.data
  const [enabled, setEnabled] = useState(false)
  const [days, setDays] = useState('30')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ask, setAsk] = useState<{ projects: number; channels: number } | null>(null)
  const [loaded, setLoaded] = useState<number | null>(null)

  // The form follows the server's values whenever a newer version arrives (first read, a conflict, another tab).
  useEffect(() => {
    if (!data || loaded === data.version) return
    setEnabled(data.spaceCleanupEnabled)
    setDays(String(data.spaceCleanupDays))
    setLoaded(data.version)
  }, [data, loaded])

  const parsed = parseDays(days)
  const editable = data?.canManage === true
  const changed = data !== undefined && (enabled !== data.spaceCleanupEnabled || (parsed !== null && parsed !== data.spaceCleanupDays))

  const save = async (confirmEligible: boolean) => {
    if (!data || busy) return
    const period = parsed ?? data.spaceCleanupDays
    setBusy(true)
    setError(null)
    try {
      const saved: TrashSettings = await api.setTrashSettings(workspaceId, { spaceCleanupEnabled: enabled, spaceCleanupDays: period, expectedVersion: data.version, confirmEligible })
      queryClient.setQueryData(purgeKeys.settings(workspaceId), saved)
      setAsk(null)
      notify({ message: t('life.cleanup.saved') })
    } catch (caught) {
      if (isApiError(caught) && caught.status === 409 && caught.code === 'cleanup_would_delete') {
        const details = caught.details as { projects?: number; channels?: number } | undefined
        setAsk({ projects: details?.projects ?? 0, channels: details?.channels ?? 0 })
      } else if (isApiError(caught) && caught.status === 409 && caught.code === 'version_conflict') {
        setAsk(null)
        setError(t('life.cleanup.conflict'))
        await queryClient.invalidateQueries({ queryKey: purgeKeys.settings(workspaceId) })
        setLoaded(null)
      } else {
        setAsk(null)
        setError(t('life.cleanup.error'))
      }
    } finally {
      setBusy(false)
    }
  }

  if (settings.isPending || !data) return null
  const ticketLine = data.ticketRetentionDays > 0 ? t('life.cleanup.tickets', { days: String(data.ticketRetentionDays) }) : t('life.cleanup.ticketsOff')
  const lastRun = data.lastRunAt
    ? t('life.cleanup.lastRun', { date: formatStamp(data.lastRunAt, locale), purged: String(data.lastRunPurged ?? 0), held: String(data.lastRunHeld ?? 0), failed: String(data.lastRunFailed ?? 0) })
    : null

  return (
    <section className="life-cleanup" aria-labelledby="life-cleanup-title">
      <h2 id="life-cleanup-title">{t('life.cleanup.title')}</h2>
      <p className="hint">{t('life.cleanup.lead')}</p>
      <form
        className="life-cleanup-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (changed && parsed !== null) void save(false)
        }}
      >
        <label className="life-cleanup-switch">
          <input type="checkbox" checked={enabled} disabled={!editable || busy} onChange={(event) => setEnabled(event.target.checked)} />
          <span>{t('life.cleanup.enable')}</span>
        </label>
        <label className="field">
          <span className="field-label">{t('life.cleanup.days')}</span>
          <input type="text" inputMode="numeric" value={days} disabled={!editable || busy} aria-invalid={parsed === null || undefined} aria-describedby="life-cleanup-days-hint" onChange={(event) => setDays(event.target.value)} />
          <small id="life-cleanup-days-hint" className={parsed === null ? 'field-hint is-error' : 'field-hint'}>{parsed === null ? t('life.cleanup.invalid') : t('life.cleanup.daysHint')}</small>
        </label>
        {editable ? (
          <div className="row-actions">
            <Button type="submit" disabled={busy || !changed || parsed === null} aria-busy={busy || undefined}>{busy ? t('life.cleanup.saving') : t('life.cleanup.save')}</Button>
          </div>
        ) : (
          <p className="hint">{t('life.cleanup.readOnly')}</p>
        )}
      </form>
      <div aria-live="polite">{error ? <p className="board-error" role="alert">{error}</p> : null}</div>
      <ul className="life-cleanup-notes hint">
        <li>{ticketLine}</li>
        <li>{t('life.cleanup.docs')}</li>
        <li>{t('life.cleanup.messages')}</li>
      </ul>
      {lastRun ? <p className="hint" role="status">{lastRun}</p> : null}
      {(data.lastRunFailed ?? 0) > 0 ? <p className="board-error" role="status">{t('life.cleanup.failedNotice')}</p> : null}
      <Dialog open={ask !== null} title={t('life.cleanup.confirmTitle')} onClose={() => { if (!busy) setAsk(null) }} size="sm">
        <div className="life-confirm">
          <p className="confirm-body">{t('life.cleanup.confirmBody', { projects: String(ask?.projects ?? 0), channels: String(ask?.channels ?? 0) })}</p>
          <div className="dialog-actions life-confirm-actions">
            <Button type="button" variant="secondary" data-autofocus disabled={busy} onClick={() => setAsk(null)}>{t('life.cancel')}</Button>
            <Button type="button" variant="danger" disabled={busy} aria-busy={busy || undefined} onClick={() => void save(true)}>{busy ? t('life.cleanup.saving') : t('life.cleanup.confirmGo')}</Button>
          </div>
        </div>
      </Dialog>
    </section>
  )
}
