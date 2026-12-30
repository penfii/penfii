import { useState } from 'react'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import type { DndSettings, NotificationPreferences } from '@penfii/contracts'
import { isVersionConflict } from '@penfii/api-client'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { localTimeZone } from './reminderTimes'
import { PushSettings } from '../push/PushSettings'
import '../../pages/settingsActions.css'
import { mergeUnits, useVersionedDraft, type Versioned } from '../../app/useVersionedDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { DraftNotice } from '../../ui/DraftNotice'
import { QueryError } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

const DEFAULT_SCHEDULE = { days: [0, 1, 2, 3, 4], start: '22:00', end: '07:00' }

type Prefs = Pick<NotificationPreferences, 'level' | 'dnd' | 'external'>

/** Quiet hours are one item: days of one side with times of the other would be hours nobody chose. */
const merge = mergeUnits<Prefs>([
  { key: 'level', pick: (prefs) => prefs.level, put: (into, from) => ({ ...into, level: from.level }) },
  { key: 'enabled', pick: (prefs) => prefs.dnd.enabled, put: (into, from) => ({ ...into, dnd: { ...into.dnd, enabled: from.dnd.enabled } }) },
  { key: 'schedule', pick: (prefs) => prefs.dnd.schedule, put: (into, from) => ({ ...into, dnd: { ...into.dnd, schedule: from.dnd.schedule } }) },
  { key: 'snooze', pick: (prefs) => prefs.dnd.snoozeUntil, put: (into, from) => ({ ...into, dnd: { ...into.dnd, snoozeUntil: from.dnd.snoozeUntil } }) },
])

const versioned = (prefs: NotificationPreferences): Versioned<Prefs> => ({ value: { level: prefs.level, dnd: prefs.dnd, external: prefs.external }, version: prefs.version })

/**
 * What reaches the Inbox, Do Not Disturb and muted channels. DMs, mentions, replies, assignments and
 * reminders always arrive; Do Not Disturb never removes anything from the Inbox.
 */
export function NotificationSettings() {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const prefs = useQuery(queries.notificationPreferences())
  const muted = useQuery(queries.mutedChannels())
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const form = useVersionedDraft<Prefs>({ id: 'me', latest: prefs.data ? { ...versioned(prefs.data), readAt: prefs.dataUpdatedAt } : undefined, error: prefs.error, merge })

  if (form.closed && prefs.dataUpdatedAt > 0) return <AccessEnded title={t('draft.closed.title')} body={t('draft.closed.body')} texts={[]} />
  const current = prefs.data
  const draft = form.value
  if (!current || !draft) {
    return prefs.isError ? <QueryError query={prefs} message={t('notify.error')} compact /> : <p className="hint" role="status">{t('loading')}</p>
  }
  const { level, dnd } = draft
  const schedule = dnd.schedule
  const busy = saving || form.applying
  // The server takes equal times and is then never quiet (start <= time < end holds for no time): refused here.
  const sameTimes = dnd.enabled && schedule !== null && schedule !== undefined && schedule.start === schedule.end

  function setLevel(next: Prefs['level']) {
    setMessage('')
    form.edit((value) => ({ ...value, level: next }))
  }
  function setDnd(next: DndSettings) {
    setMessage('')
    form.edit((value) => ({ ...value, dnd: next }))
  }
  async function save(next: DndSettings = dnd) {
    const sent: Prefs = { ...draft!, dnd: next }
    if (next !== dnd) setDnd(next)
    setMessage('')
    setSaving(true)
    try {
      const stored = await api.saveNotificationPreferences({ ...sent, expectedVersion: form.baseVersion })
      form.saved(sent, versioned(stored))
      setMessage(t('notify.saved'))
    } catch (error) {
      if (isVersionConflict(error)) form.conflict()
      else setMessage(t(noAnswer(error) ? 'lost.save' : 'notify.error'))
    } finally {
      setSaving(false)
    }
    await queryClient.invalidateQueries({ queryKey: queryKeys.notificationPreferences })
  }
  function toggleDay(day: number) {
    if (!schedule) return
    const days = schedule.days.includes(day) ? schedule.days.filter((d) => d !== day) : [...schedule.days, day].sort()
    setDnd({ ...dnd, schedule: { ...schedule, days } })
  }
  async function reread() {
    return versioned((await prefs.refetch({ throwOnError: true })).data!)
  }
  function describe(key: string, latest: Prefs) {
    if (key === 'level') return { name: t('notify.level'), latest: t(`notify.level.${latest.level}`) }
    if (key === 'enabled') return { name: t('notify.dnd.enabled'), latest: t(latest.dnd.enabled ? 'draft.on' : 'draft.off') }
    if (key === 'snooze') return { name: t('notify.dnd.snooze'), latest: latest.dnd.snoozeUntil ? formatStamp(latest.dnd.snoozeUntil, locale) : t('draft.none') }
    const hours = latest.dnd.schedule
    return { name: t('notify.dnd.schedule'), latest: hours ? `${hours.days.map((day) => t(`notify.day.${day as 0}`)).join(', ')} ${hours.start}–${hours.end} (${hours.timeZone})` : t('draft.none') }
  }

  return (
    <>
    <section className="card settings-card notification-settings" aria-labelledby="notify-title">
      {form.dirty ? <ShortLeaveGuard active /> : null}
      <h2 id="notify-title">{t('notify.title')}</h2>
      <p>{t('notify.lead')}</p>
      <fieldset>
        <legend>{t('notify.level')}</legend>
        {(['ALL', 'DIRECT_ONLY'] as const).map((value) => (
          <label key={value} className="radio-row">
            <input type="radio" name="notify-level" checked={level === value} onChange={() => setLevel(value)} />
            {t(`notify.level.${value}`)}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>{t('notify.dnd')}</legend>
        <p className="hint">{t('notify.dnd.help')}</p>
        <label className="radio-row">
          <input
            type="checkbox"
            checked={dnd.enabled}
            onChange={(event) => setDnd({ ...dnd, enabled: event.target.checked, schedule: event.target.checked && !dnd.schedule ? { ...DEFAULT_SCHEDULE, timeZone: localTimeZone() } : dnd.schedule })}
          />
          {t('notify.dnd.enabled')}
        </label>
        {dnd.enabled && schedule ? (
          <div className="dnd-schedule">
            <div role="group" aria-label={t('notify.dnd.days')}>
              {([0, 1, 2, 3, 4, 5, 6] as const).map((day) => (
                <label key={day} className="day-toggle">
                  <input type="checkbox" checked={schedule.days.includes(day)} onChange={() => toggleDay(day)} />
                  {t(`notify.day.${day}`)}
                </label>
              ))}
            </div>
            <label>{t('notify.dnd.start')} <input type="time" value={schedule.start} onChange={(event) => setDnd({ ...dnd, schedule: { ...schedule, start: event.target.value } })} /></label>
            <label>{t('notify.dnd.end')} <input type="time" value={schedule.end} aria-invalid={sameTimes} aria-describedby={sameTimes ? 'dnd-same-times' : undefined} onChange={(event) => setDnd({ ...dnd, schedule: { ...schedule, end: event.target.value } })} /></label>
            <small className="hint">{schedule.timeZone}</small>
            {sameTimes ? <p id="dnd-same-times" className="form-error" role="alert">{t('notify.dnd.sameTimes')}</p> : null}
          </div>
        ) : null}
        <Button type="button" variant="secondary" disabled={busy || sameTimes} onClick={() => void save({ ...dnd, enabled: true, snoozeUntil: new Date(Date.now() + 3_600_000).toISOString() })}>{t('notify.dnd.snooze')}</Button>
        {current.dndActive ? <p className="hint" role="status">{t('notify.dnd.active')}</p> : null}
      </fieldset>
      <DraftNotice draft={form} reread={reread} readFailed={prefs.isError} describe={describe} />
      <div className="settings-actions">
        <Button type="button" disabled={busy || sameTimes} onClick={() => void save()}>{t('notify.save')}</Button>
        {message ? <p role="status">{message}</p> : null}
      </div>
      <MutedChannels query={muted} />
    </section>
    <PushSettings />
    </>
  )
}

function MutedChannels({ query }: { query: UseQueryResult<{ channelIds: string[] }> }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const ids = query.data?.channelIds ?? []
  return (
    <div className="muted-channels">
      <h3>{t('notify.muted.title')}</h3>
      {/* "None muted" only when the server said so: a read that failed or was refused says that it failed. */}
      {!query.data && query.isError ? <QueryError query={query} compact /> : null}
      {query.data && ids.length === 0 ? <p className="hint">{t('notify.muted.empty')}</p> : null}
      <ul>
        {ids.map((id) => (
          <li key={id}>
            <ChannelName id={id} />{' '}
            <Button type="button" variant="ghost" onClick={() => void api.muteChannel(id, false).then(() => queryClient.invalidateQueries({ queryKey: queryKeys.mutedChannels }))}>{t('notify.muted.unmute')}</Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function ChannelName({ id }: { id: string }) {
  const queryClient = useQueryClient()
  // The Space list is already loaded for the shell; read the channel's name from it when present.
  const spaces = queryClient.getQueriesData<{ channels: Array<{ id: string; name: string }> }>({ queryKey: queryKeys.all.space })
  for (const [, space] of spaces) {
    const channel = space?.channels.find((item) => item.id === id)
    if (channel) return <strong>#{channel.name}</strong>
  }
  return <strong>#{id.slice(0, 8)}</strong>
}
