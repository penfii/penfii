import { useState } from 'react'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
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
import { mergeUnits, useVersionedDraft, type Versioned } from '../../app/useVersionedDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { DraftNotice } from '../../ui/DraftNotice'
import { noAnswer } from '../../ui/lostAnswer'

const MIN_DAYS = 1
const MAX_DAYS = 3650

/** The days as the person typed them: a whole number from 1 to 3650, or null. */
export function parseDays(text: string): number | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null
  const days = Number(text.trim())
  return days >= MIN_DAYS && days <= MAX_DAYS ? days : null
}

type Cleanup = { enabled: boolean; days: string }

const merge = mergeUnits<Cleanup>([
  { key: 'enabled', pick: (form) => form.enabled, put: (into, from) => ({ ...into, enabled: from.enabled }) },
  { key: 'days', pick: (form) => form.days, put: (into, from) => ({ ...into, days: from.days }) },
])

const versioned = (settings: TrashSettings): Versioned<Cleanup> => ({ value: { enabled: settings.spaceCleanupEnabled, days: String(settings.spaceCleanupDays) }, version: settings.version })

/**
 * The Workspace's setting of the automatic clean-up of the Project and channel trash (PFI-195). Off until a Workspace owner or
 * admin turns it on; 30 days when they do. Everyone who sees the screen reads it, only an owner or admin changes it. The save
 * is versioned (when someone saved first, what was typed stays and the person chooses), keeps what was typed on a failure, and, when turning it on
 * or shortening the period would make items due, asks first with the server's counts. Documents and messages are said not to
 * be cleaned up by this setting, and the Tickets' own retention is shown, never changed here.
 */
export function TrashCleanupSettings({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const settings = useQuery(purgeQueries.settings(workspaceId))
  const data = settings.data
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [ask, setAsk] = useState<{ projects: number; channels: number } | null>(null)
  const form = useVersionedDraft<Cleanup>({ id: workspaceId, latest: data ? { ...versioned(data), readAt: settings.dataUpdatedAt } : undefined, error: settings.error, merge })

  const enabled = form.value?.enabled ?? false
  const days = form.value?.days ?? ''
  const parsed = parseDays(days)
  const editable = data?.canManage === true
  const changed = form.dirty

  const save = async (confirmEligible: boolean) => {
    const sent = form.value
    if (!data || !sent || busy) return
    const period = parsed ?? data.spaceCleanupDays
    setBusy(true)
    setError(null)
    try {
      const saved: TrashSettings = await api.setTrashSettings(workspaceId, { spaceCleanupEnabled: sent.enabled, spaceCleanupDays: period, expectedVersion: form.baseVersion, confirmEligible })
      queryClient.setQueryData(purgeKeys.settings(workspaceId), saved)
      form.saved(sent, versioned(saved))
      setAsk(null)
      notify({ message: t('life.cleanup.saved') })
    } catch (caught) {
      if (isApiError(caught) && caught.status === 409 && caught.code === 'cleanup_would_delete') {
        const details = caught.details as { projects?: number; channels?: number } | undefined
        setAsk({ projects: details?.projects ?? 0, channels: details?.channels ?? 0 })
      } else if (isApiError(caught) && caught.status === 409 && caught.code === 'version_conflict') {
        setAsk(null)
        form.conflict()
        await queryClient.invalidateQueries({ queryKey: purgeKeys.settings(workspaceId) })
      } else {
        setAsk(null)
        setError(t(noAnswer(caught) ? 'lost.save' : 'life.cleanup.error'))
      }
    } finally {
      setBusy(false)
    }
  }
  const locked = busy || form.applying
  async function reread() {
    return versioned((await settings.refetch({ throwOnError: true })).data!)
  }
  function describe(key: string, latest: Cleanup) {
    return key === 'enabled'
      ? { name: t('life.cleanup.enable'), latest: t(latest.enabled ? 'draft.on' : 'draft.off') }
      : { name: t('life.cleanup.days'), latest: latest.days }
  }

  if (form.closed && settings.dataUpdatedAt > 0) return <AccessEnded title={t('draft.closed.title')} body={t('draft.closed.body')} texts={[]} />
  if (!data || !form.value) return null
  const ticketLine = data.ticketRetentionDays > 0 ? t('life.cleanup.tickets', { days: String(data.ticketRetentionDays) }) : t('life.cleanup.ticketsOff')
  const lastRun = data.lastRunAt
    ? t('life.cleanup.lastRun', { date: formatStamp(data.lastRunAt, locale), purged: data.lastRunPurged ?? 0, held: data.lastRunHeld ?? 0, failed: data.lastRunFailed ?? 0 })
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
        {editable && changed ? <ShortLeaveGuard active /> : null}
        <label className="life-cleanup-switch">
          <input type="checkbox" checked={enabled} disabled={!editable || locked} onChange={(event) => { setError(null); form.edit((value) => ({ ...value, enabled: event.target.checked })) }} />
          <span>{t('life.cleanup.enable')}</span>
        </label>
        <label className="field">
          <span className="field-label">{t('life.cleanup.days')}</span>
          <input type="text" inputMode="numeric" value={days} disabled={!editable || locked} aria-invalid={parsed === null || undefined} aria-describedby="life-cleanup-days-hint" onChange={(event) => { setError(null); form.edit((value) => ({ ...value, days: event.target.value })) }} />
          <small id="life-cleanup-days-hint" className={parsed === null ? 'field-hint is-error' : 'field-hint'}>{parsed === null ? t('life.cleanup.invalid') : t('life.cleanup.daysHint')}</small>
        </label>
        <DraftNotice draft={form} reread={reread} readFailed={settings.isError} describe={describe} />
        {editable ? (
          <div className="row-actions">
            <Button type="submit" disabled={locked || !changed || parsed === null} aria-busy={busy || undefined}>{busy ? t('life.cleanup.saving') : t('life.cleanup.save')}</Button>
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
          <p className="confirm-body">{t('life.cleanup.confirmBody', { projects: ask?.projects ?? 0, channels: ask?.channels ?? 0 })}</p>
          <div className="dialog-actions life-confirm-actions">
            <Button type="button" variant="secondary" data-autofocus disabled={busy} onClick={() => setAsk(null)}>{t('life.cancel')}</Button>
            <Button type="button" variant="danger" disabled={busy} aria-busy={busy || undefined} onClick={() => void save(true)}>{busy ? t('life.cleanup.saving') : t('life.cleanup.confirmGo')}</Button>
          </div>
        </div>
      </Dialog>
    </section>
  )
}
