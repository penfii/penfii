import { ChosenSelect } from '../../design/ChosenSelect'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { CalendarInterval, CalendarWeekday, EstimateUnit, ProjectCalendar, ProjectCalendarView } from '@penfii/contracts'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { errorCode } from './ticketModel'
import { ReadOnlyBadge } from './ReadOnlyBadge'
import { timeZones } from './zonedTime'
import { CloseIcon } from '../../design/icons'
import { refreshOwn } from '../../data/ownWrites'
import { CountedInput } from '../../ui/countedInput'
import { SHORT_NAME_MAX } from '../../ui/fieldLimits'
import { shortLength } from '../../ui/shortCount'
import { useVersionedDraft, type Versioned, type VersionedDraft } from '../../app/useVersionedDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { DraftNotice } from '../../ui/DraftNotice'
import { DAYS, definitionFrom, draftFrom, mergeCalendar, withHoliday, type CalendarDraft } from './calendarDraft'
import { noAnswer } from '../../ui/lostAnswer'

const UNITS: EstimateUnit[] = ['NONE', 'POINTS', 'HOURS']

/**
 * The Project's estimate unit. Task estimates are written in it. Changing it never converts what
 * is already written, and while a Sprint is active the server refuses every change except the
 * first choice of a unit.
 */
export function EstimateUnitSection({ projectId, unit, readOnly = false }: { projectId: string; unit: EstimateUnit; readOnly?: boolean }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const save = useMutation({
    mutationFn: (next: EstimateUnit) => api.setProjectEstimateUnit(projectId, next),
    onSuccess: () => setMessage({ tone: 'ok', text: t('projectSettings.estimate.saved') }),
    onError: (cause) => setMessage({ tone: 'error', text: errorCode(cause) === 'estimate_unit_locked' ? t('projectSettings.estimate.locked') : t(noAnswer(cause) ? 'lost.save' : 'projectSettings.estimate.error') }),
    onSettled: async () => {
      await refreshOwn(queryClient, [queryKeys.projectBoard(projectId), queryKeys.projectPlanning(projectId)])
    },
  })

  function change(next: EstimateUnit): Promise<unknown> | undefined {
    if (next === unit) return undefined
    setMessage(null)
    // The promise ends the hold of the chosen unit exactly when the save ends.
    return save.mutateAsync(next).catch(() => undefined)
  }

  return (
    <section className="plan-settings" aria-labelledby="estimate-unit-title">
      <h3 id="estimate-unit-title">{t('projectSettings.estimate.title')}</h3>
      <ReadOnlyBadge readOnly={readOnly} />
      <p>{t('projectSettings.estimate.help')}</p>
      <p className="hint">{t('projectSettings.estimate.rule')}</p>
      {/* A read-only Project shows the unit as text: no picker, no arrow (PFI-178). */}
      {readOnly ? <p className="prop-frozen">{t(`work.estimate.unit.${unit}`)}</p> : <ChosenSelect aria-label={t('projectSettings.estimate.title')} value={unit} disabled={save.isPending} holdChosen onChoose={(next) => change(UNITS.find((item) => item === next) ?? unit)}>
        {UNITS.map((item) => (
          <option key={item} value={item}>{t(`work.estimate.unit.${item}`)}</option>
        ))}
      </ChosenSelect>}
      {message && !save.isPending ? <p className={message.tone === 'error' ? 'board-error' : 'hint'} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p> : null}
    </section>
  )
}

/**
 * The Project's work calendar: weekly working hours and whole-day holidays in one time zone. It is
 * created on purpose: with none, the form shows a proposal that does nothing until it is saved.
 * Saving needs the version the editing started from, so a calendar changed by someone else is never overwritten.
 */
export function CalendarSection({ projectId, readOnly = false }: { projectId: string; readOnly?: boolean }) {
  return <CalendarForm key={projectId} projectId={projectId} readOnly={readOnly} />
}

/** What a read or a save says about the stored calendar, as the form's values. */
function versionedView(view: ProjectCalendarView): Versioned<CalendarDraft> {
  const stored = view.calendar
  if (stored) return versioned(stored)
  return { value: draftFrom(view.suggestion?.timeZone ?? 'UTC', view.suggestion?.definition ?? { version: 1, week: {}, holidays: [] }), version: 0 }
}
function versioned(calendar: ProjectCalendar): Versioned<CalendarDraft> {
  return { value: draftFrom(calendar.timeZone, calendar.definition), version: calendar.version }
}

type Sending = { sent: CalendarDraft; version: number; saved: VersionedDraft<CalendarDraft>['saved']; conflict: () => void }

function CalendarForm({ projectId, readOnly }: { projectId: string; readOnly: boolean }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const calendar = useQuery(queries.projectCalendar(projectId))
  const view = calendar.data
  const form = useVersionedDraft<CalendarDraft>({ id: projectId, latest: view ? { ...versionedView(view), readAt: calendar.dataUpdatedAt } : undefined, error: calendar.error, merge: mergeCalendar })
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const holidayInput = useRef<HTMLInputElement>(null)

  const put = useMutation({
    mutationFn: ({ sent, version }: Sending) => api.putProjectCalendar(projectId, { expectedVersion: version, timeZone: sent.zone.trim(), definition: definitionFrom(sent) }),
    onSuccess: (stored, sending) => {
      sending.saved(sending.sent, versioned(stored))
      setMessage({ tone: 'ok', text: t('projectSettings.calendar.saved') })
    },
    onError: (cause, sending) => {
      const code = errorCode(cause)
      if (code === 'calendar_version_conflict') sending.conflict()
      else setMessage({ tone: 'error', text: code === 'validation' || code === 'validation_failed' ? t('projectSettings.calendar.invalid') : t(noAnswer(cause) ? 'lost.save' : 'projectSettings.calendar.error') })
    },
    onSettled: () => refreshOwn(queryClient, [queryKeys.projectCalendar(projectId)]),
  })
  const busy = put.isPending || form.applying

  if (form.closed && calendar.dataUpdatedAt > 0) {
    const added = form.lost ? form.lost.value.holidays.filter((holiday) => !form.lost!.base.holidays.some((item) => item.date === holiday.date && item.name === holiday.name)).map((holiday) => holiday.name) : []
    const typed = [...added, form.lost?.value.pendingName.trim() ?? ''].filter(Boolean).join('\n')
    return <AccessEnded title={t('draft.closed.title')} body={t('draft.closed.body')} texts={typed ? [{ part: 'name', text: typed }] : []} />
  }
  const draft = form.value
  if (!view || !draft) {
    return calendar.isError
      ? <p className="board-error" role="alert">{t('projectSettings.calendar.loadError')}</p>
      : <p className="hint" role="status">{t('loading')}</p>
  }
  const stored = view.calendar
  const manage = view.canManage && !readOnly
  const known = timeZones()
  const zoneUnknown = draft.zone.trim() !== '' && known.length > 0 && !known.includes(draft.zone.trim())
  const holidayDate = draft.pendingDate
  const holidayName = draft.pendingName

  function edit(update: (current: CalendarDraft) => CalendarDraft) {
    setMessage(null)
    form.edit(update)
  }
  function setInterval(day: CalendarWeekday, index: number, change: Partial<CalendarInterval>) {
    edit((current) => ({ ...current, week: { ...current.week, [day]: current.week[day].map((item, at) => (at === index ? { ...item, ...change } : item)) } }))
  }

  function save(event: FormEvent) {
    event.preventDefault()
    if (!draft) return
    setMessage(null)
    put.mutate({ sent: draft, version: form.baseVersion, saved: form.saved, conflict: form.conflict })
  }

  function addHoliday() {
    if (!holidayDate || !holidayName.trim()) return
    if (shortLength(holidayName) > SHORT_NAME_MAX) {
      holidayInput.current?.focus()
      return
    }
    edit((current) => ({ ...current, holidays: withHoliday(current.holidays, holidayDate, holidayName.trim()), pendingDate: '', pendingName: '' }))
  }

  async function reread() {
    return versionedView((await calendar.refetch({ throwOnError: true })).data!)
  }

  function describe(key: string, latest: CalendarDraft) {
    const [kind, first = '', index = '', field] = key.split(':')
    if (kind === 'zone') return { name: t('projectSettings.calendar.zone'), latest: latest.zone }
    if (kind === 'holiday') return { name: `${t('projectSettings.calendar.holidays')} ${first}`, latest: latest.holidays.find((item) => item.date === first)?.name ?? t('draft.none') }
    const day = first as CalendarWeekday
    const label = t(`projectSettings.calendar.day.${day}`)
    if (field === 'from' || field === 'to') {
      const nth = latest.week[day].length > 1 ? ` ${Number(index) + 1}` : ''
      return { name: `${label}${nth} ${t(`projectSettings.calendar.${field}`)}`, latest: latest.week[day][Number(index)]?.[field] ?? t('draft.none') }
    }
    return { name: label, latest: latest.week[day].map((item) => `${item.from}–${item.to}`).join(', ') || t('projectSettings.calendar.dayOff') }
  }

  return (
    <section className="plan-settings calendar-settings" aria-labelledby="calendar-title">
      <h3 id="calendar-title">{t('projectSettings.calendar.title')}</h3>
      <ReadOnlyBadge readOnly={readOnly} />
      <p>{t('projectSettings.calendar.help')}</p>
      {stored ? <small className="hint">{t('projectSettings.calendar.version', { version: String(stored.version) })}</small> : <p className="hint">{t('projectSettings.calendar.missing')}</p>}
      <form className="stack" onSubmit={save}>
        {manage && form.dirty ? <ShortLeaveGuard active /> : null}
        <label className="calendar-zone">
          <span>{t('projectSettings.calendar.zone')}</span>
          {readOnly ? <span className="prop-frozen">{draft.zone}</span> : (
            <>
              <input aria-label={t('projectSettings.calendar.zone')} list="calendar-time-zones" value={draft.zone} disabled={!manage || busy} onChange={(event) => edit((current) => ({ ...current, zone: event.target.value }))} />
              <datalist id="calendar-time-zones">{known.map((name) => <option key={name} value={name} />)}</datalist>
              <small className="hint">{zoneUnknown ? t('projectSettings.calendar.zoneUnknown') : t('projectSettings.calendar.zoneHint')}</small>
            </>
          )}
        </label>
        <fieldset className="calendar-week">
          <legend>{t('projectSettings.calendar.week')}</legend>
          {DAYS.map((day) => {
            const label = t(`projectSettings.calendar.day.${day}`)
            return (
              <div key={day} className="calendar-day">
                <strong>{label}</strong>
                {draft.week[day].length === 0 ? <small className="hint">{t('projectSettings.calendar.dayOff')}</small> : null}
                {draft.week[day].map((interval, index) => (
                  readOnly ? <span key={index} className="calendar-interval prop-frozen">{interval.from}–{interval.to}</span> : <span key={index} className="calendar-interval">
                    <input aria-label={`${label} ${t('projectSettings.calendar.from')}`} value={interval.from} placeholder="09:00" size={5} maxLength={5} disabled={!manage || busy} onChange={(event) => setInterval(day, index, { from: event.target.value })} />
                    –
                    <input aria-label={`${label} ${t('projectSettings.calendar.to')}`} value={interval.to} placeholder="18:00" size={5} maxLength={5} disabled={!manage || busy} onChange={(event) => setInterval(day, index, { to: event.target.value })} />
                    {manage ? (
                      <button type="button" className="icon-button" aria-label={t('projectSettings.calendar.removeInterval', { day: label })} disabled={busy} onClick={() => edit((current) => ({ ...current, week: { ...current.week, [day]: current.week[day].filter((_, at) => at !== index) } }))}><CloseIcon /></button>
                    ) : null}
                  </span>
                ))}
                {manage ? (
                  <Button type="button" variant="ghost" disabled={busy} onClick={() => edit((current) => ({ ...current, week: { ...current.week, [day]: [...current.week[day], { from: '09:00', to: '18:00' }] } }))}>
                    {t('projectSettings.calendar.addInterval', { day: label })}
                  </Button>
                ) : null}
              </div>
            )
          })}
        </fieldset>
        <fieldset className="calendar-holidays">
          <legend>{t('projectSettings.calendar.holidays')}</legend>
          {draft.holidays.length === 0 ? <small className="hint">{t('projectSettings.calendar.noHolidays')}</small> : null}
          <ul>
            {draft.holidays.map((holiday) => (
              <li key={holiday.date}>
                <time dateTime={holiday.date}>{holiday.date}</time> {holiday.name}
                {manage ? (
                  <button type="button" className="icon-button" aria-label={t('projectSettings.calendar.removeHoliday', { name: holiday.name })} disabled={busy} onClick={() => edit((current) => ({ ...current, holidays: current.holidays.filter((item) => item.date !== holiday.date) }))}><CloseIcon /></button>
                ) : null}
              </li>
            ))}
          </ul>
          {manage ? (
            <div className="prop-inline">
              <input type="date" aria-label={t('projectSettings.calendar.holidayDate')} value={holidayDate} disabled={busy} onChange={(event) => edit((current) => ({ ...current, pendingDate: event.target.value }))} />
              <CountedInput ref={holidayInput} aria-label={t('projectSettings.calendar.holidayName')} placeholder={t('projectSettings.calendar.holidayName')} limit={SHORT_NAME_MAX} value={holidayName} disabled={busy} onChange={(event) => edit((current) => ({ ...current, pendingName: event.target.value }))} />
              <Button type="button" variant="secondary" disabled={busy || !holidayDate || !holidayName.trim()} aria-describedby="holiday-needs" onClick={addHoliday}>{t('projectSettings.calendar.addHoliday')}</Button>
            </div>
          ) : null}
          {manage && (!holidayDate || !holidayName.trim()) ? <small className="hint" id="holiday-needs">{t('projectSettings.calendar.holidayNeeds')}</small> : null}
        </fieldset>
        <DraftNotice draft={form} reread={reread} readFailed={calendar.isError} describe={describe} />
        {manage && form.dirty && !message && form.phase === 'idle' ? <p className="hint" role="status">{t('projectSettings.calendar.unsaved')}</p> : null}
        {message ? <p className={message.tone === 'error' ? 'board-error' : 'hint'} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p> : null}
        {manage ? <Button type="submit" disabled={busy}>{stored ? t('projectSettings.calendar.save') : t('projectSettings.calendar.create')}</Button> : null}
      </form>
    </section>
  )
}
