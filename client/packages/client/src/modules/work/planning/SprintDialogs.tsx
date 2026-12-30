import { useState, type FormEvent } from 'react'
import './planning.css'
import { TypedDialog } from '../../../ui/TypedDialog'
import { useQuery } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { EstimateUnit, ProjectPlanning, Sprint, SprintArchiveChoice, SprintState } from '@penfii/contracts'
import { api } from '../../../api'
import { Button, Dialog } from '../../../design/ui'
import { useI18n } from '../../../i18n/I18nProvider'
import { queries } from '../../../data/queries'
import { velocityAverage } from '../ReportPanels'
import { useNow } from '../../../ui/useNow'
import { ShortMarkdownField, ShortMarkdownView } from '../../markdown-editor/ShortField'
import { shortLength, shortText } from '../../../ui/shortCount'
import { browserZone, localInputToInstant, timeZones } from '../zonedTime'
import { CountedInput, focusFirstOver } from '../../../ui/countedInput'
import { SHORT_NAME_MAX } from '../../../ui/fieldLimits'
import { QueryError } from '../../../ui/QueryError'
import { isAccessRefusal } from '../../../ui/accessRefusal'
import { noAnswer, useRetryKey } from '../../../ui/lostAnswer'
import { SHORT_TEXT_MAX, useProjectRows } from './shared'
import { type Command, createFailure, DialogFailure, failureText, useDialogCommand, useDoneAfterAll, useSentItem } from './command'

function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

const DURATIONS = [1, 2, 3, 4] as const

/** Create a Sprint: the start follows the previous Sprint, the end follows the chosen length and can still be edited. */
export function SprintCreateDialog({ projectId, planning, startsAfter, command, onDone }: { projectId: string; planning: ProjectPlanning; startsAfter: string; command: Command; onDone: () => void }) {
  const { t } = useI18n()
  const now = new Date(useNow())
  const today = `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const firstStart = startsAfter ? addDays(startsAfter, 1) : today
  const [name, setName] = useState('')
  const [goal, setGoal] = useState('')
  const [starts, setStarts] = useState(firstStart)
  const [weeks, setWeeks] = useState<number>(2)
  const [ends, setEnds] = useState(addDays(firstStart, 13))
  // Both are optional: left alone, a Sprint takes the Workspace time zone and the Project's unit.
  const [zone, setZone] = useState('')
  const [unit, setUnit] = useState<'' | EstimateUnit>('')
  const { keyFor } = useRetryKey()
  const asked = useDialogCommand(command, t('planning.sprint.new'), onDone)
  const { send, busy, refused } = asked
  const body = { name: name.trim(), ...(shortText(goal) ? { goal: shortText(goal) } : {}), startsOn: starts, endsOn: ends, ...(zone.trim() ? { timeZone: zone.trim() } : {}), ...(unit ? { estimateUnit: unit } : {}) }
  const sent = useSentItem(planning.sprints, body, (item, was) => item.name === was.name && item.startsOn === was.startsOn && item.endsOn === was.endsOn && (item.goal ?? '') === (was.goal ?? ''))
  useDoneAfterAll(asked.lost && sent.made, t('planning.done.created', { name: body.name }), onDone)
  const off = busy || refused || !planning.canManage
  const backwards = starts !== '' && ends !== '' && ends < starts
  const ready = name.trim() !== '' && starts !== '' && ends !== '' && !backwards && shortLength(goal) <= SHORT_TEXT_MAX

  async function create(event: FormEvent) {
    event.preventDefault()
    if (focusFirstOver(event.currentTarget)) return
    if (!ready || off) return
    sent.note()
    if (await send(() => api.createSprint(projectId, body, keyFor(body)))) asked.close()
  }

  return (
    <TypedDialog open title={t('planning.sprint.new')} onClose={onDone} presentation="full">
      <form className="view-form planning-form" onSubmit={(event) => void create(event)}>
        <CountedInput aria-label={t('planning.sprint.name')} placeholder={t('planning.sprint.name')} value={name} limit={SHORT_NAME_MAX} autoFocus onChange={(event) => setName(event.target.value)} />
        <ShortMarkdownField label={t('planning.sprint.goal')} placeholder={t('planning.sprint.goal')} value={goal} maxChars={SHORT_TEXT_MAX} onChange={setGoal} />
        <div className="planning-dates">
          <label>
            <span>{t('planning.sprint.starts')}</span>
            <input type="date" value={starts} onChange={(event) => { setStarts(event.target.value); if (event.target.value) setEnds(addDays(event.target.value, weeks * 7 - 1)) }} />
          </label>
          <label>
            <span>{t('planning.sprint.length')}</span>
            <select value={weeks} onChange={(event) => { const next = Number(event.target.value); setWeeks(next); if (starts) setEnds(addDays(starts, next * 7 - 1)) }}>
              {DURATIONS.map((count) => <option key={count} value={count}>{t('planning.sprint.weeks', { count: count })}</option>)}
            </select>
          </label>
          <label>
            <span>{t('planning.sprint.ends')}</span>
            <input type="date" value={ends} min={starts || undefined} aria-invalid={backwards || undefined} aria-describedby={backwards ? 'sprint-ends-error' : undefined} onChange={(event) => setEnds(event.target.value)} />
          </label>
        </div>
        {backwards ? <small id="sprint-ends-error" className="field-error" role="alert">{t('planning.sprint.endsBeforeStart')}</small> : null}
        {startsAfter ? <small className="field-hint">{t('planning.sprint.startFollows', { day: startsAfter })}</small> : null}
        <details className="planning-advanced">
          <summary>{t('planning.sprint.timeZone')} · {t('planning.sprint.estimateUnit')}</summary>
          <label>
            <span>{t('planning.sprint.timeZone')}</span>
            <input aria-label={t('planning.sprint.timeZone')} list="sprint-time-zones" value={zone} placeholder="Asia/Seoul" onChange={(event) => setZone(event.target.value)} />
            <datalist id="sprint-time-zones">{timeZones().map((zoneName) => <option key={zoneName} value={zoneName} />)}</datalist>
          </label>
          <label>
            <span>{t('planning.sprint.estimateUnit')}</span>
            <select aria-label={t('planning.sprint.estimateUnit')} value={unit} onChange={(event) => setUnit(event.target.value === 'NONE' || event.target.value === 'POINTS' || event.target.value === 'HOURS' ? event.target.value : '')}>
              <option value="">—</option>
              {(['NONE', 'POINTS', 'HOURS'] as const).map((item) => <option key={item} value={item}>{t(`work.estimate.unit.${item}`)}</option>)}
            </select>
          </label>
          <small className="field-hint">{t('planning.sprint.fixedAtStart')}</small>
        </details>
        <div className="dialog-actions">
          <DialogFailure text={planning.canManage ? createFailure(t, asked, sent) : t('planning.error.refused')} />
          <Button type="button" variant="secondary" onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="submit" disabled={!ready || off}>{t('planning.sprint.create')}</Button>
        </div>
      </form>
    </TypedDialog>
  )
}

type SprintDialogProps = {
  /** As it was when the dialog was opened. */
  opened: Sprint
  /** As the plan holds it now; undefined when it is gone. */
  sprint: Sprint | undefined
  manage: boolean
  command: Command
  onDone: () => void
}

/**
 * What the three commands on a Sprint share: the version and state are those of the plan as it is read again, and the same
 * press on the same version keeps its key, so a start whose answer was lost is not refused as "already running".
 */
function useSprintCommand({ opened, sprint = opened, gone, manage, command, onDone }: Omit<SprintDialogProps, 'sprint'> & { sprint?: Sprint; gone: boolean }, from: readonly SprintState[], to: SprintState, title: string, doneText: string, sticky = false) {
  const { t } = useI18n()
  const { keyFor } = useRetryKey()
  const { send, close, busy, lost, failure, refused } = useDialogCommand(command, title, onDone)
  useDoneAfterAll(lost && !gone && sprint.state === to, doneText, onDone, sticky)
  const blocked = gone ? t('planning.delete.sprintUnavailable') : !manage ? t('planning.error.refused') : !from.includes(sprint.state) ? t('planning.error.state') : null
  const alert = busy ? null : blocked ?? failure
  return {
    sprint, keyFor, send, close, busy, blocked: blocked !== null, off: busy || refused || blocked !== null, alert,
    /** It changed under the open dialog, and nothing else says so. */
    changed: !busy && alert === null && sprint.version !== opened.version,
  }
}

export function SprintStartDialog({ workspaceId, ...props }: SprintDialogProps & { workspaceId: string }) {
  const { t } = useI18n()
  const { opened, onDone } = props
  const { sprint, keyFor, send, close, off, alert, changed } = useSprintCommand({ ...props, gone: !props.sprint }, ['PLANNED'], 'ACTIVE', t('planning.start.title', { name: opened.name }), t('planning.done.started', { name: opened.name }))
  const { tickets } = useProjectRows(sprint.projectId, workspaceId)
  const velocity = useQuery(queries.projectVelocity(sprint.projectId))
  const included = tickets.filter((ticket) => ticket.hierarchyKind === 'TASK' && ticket.sprint?.id === sprint.id)
  const unit = sprint.estimateUnit
  const estimated = included.filter((ticket) => ticket.estimate && (!unit || unit === 'NONE' || ticket.estimate.unit === unit))
  const estimate = !unit || unit === 'NONE'
    ? String(included.length)
    : String(Math.round(estimated.reduce((sum, ticket) => sum + Number(ticket.estimate?.value ?? 0), 0) * 10) / 10)
  const average = velocity.data ? velocityAverage(velocity.data.sprints) : null
  async function start() {
    if (await send(() => api.sprintCommand(sprint.id, 'start', sprint.version, keyFor({ version: sprint.version })))) close()
  }
  return (
    <Dialog open title={t('planning.start.title', { name: sprint.name })} onClose={onDone}>
      <div className="view-form">
        <p>{sprint.startsOn} – {sprint.endsOn}</p>
        {sprint.goal ? <ShortMarkdownView source={sprint.goal} /> : null}
        <p>{unit && unit !== 'NONE'
          ? t('planning.start.included', { count: included.length, estimate: t(`report.unit.${unit}`, { value: estimate }) })
          : t('planning.start.includedCount', { count: included.length })}</p>
        <p className="hint">{average === null ? t('planning.start.noAverage') : t('planning.start.average', { average: unit && unit !== 'NONE' ? t(`report.unit.${unit}`, { value: String(average) }) : String(average) })}</p>
        <small className="field-hint">{t('planning.start.note')}</small>
        {changed ? <p role="status">{t('planning.dialog.changed')}</p> : null}
        <div className="dialog-actions">
          <DialogFailure text={alert} />
          <Button type="button" variant="secondary" onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="button" disabled={off} onClick={() => void start()}>{t('planning.sprint.start')}</Button>
        </div>
      </div>
    </Dialog>
  )
}

export function SprintCancelDialog(props: SprintDialogProps) {
  const { t } = useI18n()
  const { opened, onDone } = props
  const { sprint, keyFor, send, close, off, alert, changed } = useSprintCommand({ ...props, gone: !props.sprint }, ['PLANNED', 'ACTIVE'], 'CANCELED', t('planning.cancel.title'), t('planning.done.canceled', { name: opened.name }))
  async function cancel() {
    if (await send(() => api.sprintCommand(sprint.id, 'cancel', sprint.version, keyFor({ version: sprint.version })))) close()
  }
  return (
    <Dialog open title={t('planning.cancel.title')} onClose={onDone}>
      <div className="view-form">
        <p>{t('planning.cancel.body', { name: sprint.name })}</p>
        {changed ? <p role="status">{t('planning.dialog.changed')}</p> : null}
        <div className="dialog-actions">
          <DialogFailure text={alert} />
          <Button type="button" variant="secondary" data-autofocus onClick={onDone}>{t('goBack')}</Button>
          <Button type="button" variant="danger" disabled={off} onClick={() => void cancel()}>{t('planning.sprint.cancel')}</Button>
        </div>
      </div>
    </Dialog>
  )
}

/** The one decision of closing: where the unfinished Tasks go. The preview is the place to turn back. */
export function CloseDialog(props: SprintDialogProps) {
  const { t } = useI18n()
  const { opened, onDone } = props
  const [choice, setChoice] = useState<string | null | undefined>(undefined)
  const [archiveMode, setArchiveMode] = useState<'NONE' | 'IMMEDIATE' | 'AT'>('NONE')
  const [archiveLocal, setArchiveLocal] = useState('')
  const chosen = JSON.stringify([choice, archiveMode, archiveMode === 'AT' ? archiveLocal : null])
  // What was chosen at the first press that got no answer: a Sprint that is over then was closed with that, not with what is chosen now.
  const [first, setFirst] = useState<string | null>(null)
  const other = first !== null && first !== chosen
  const { sprint, keyFor, send, close, busy, blocked, off, alert } = useSprintCommand({ ...props, gone: !props.sprint }, ['ACTIVE'], 'COMPLETED', t('planning.close.title', { name: opened.name }), t(other ? 'planning.done.completedFirst' : 'planning.done.completed', { name: opened.name }), other)
  // Not read while the Sprint is being completed: the server refuses a preview of a Sprint that is over (PFI-258).
  const preview = useQuery({ ...queries.sprintPreview(sprint.id), gcTime: 0, enabled: !busy && !blocked })
  // The next Sprint is chosen once, when it is first offered: a preview read again never moves the work somewhere else unsaid.
  if (choice === undefined && preview.data) setChoice(preview.data.defaultTargetId)
  const target = choice === undefined ? (preview.data?.defaultTargetId ?? null) : choice
  const targetGone = target !== null && preview.data !== undefined && !preview.data.targets.some((item) => item.id === target)
  // Asking again cannot help when the person may not see it (any more).
  const unreadable = isAccessRefusal(preview.error)
  const failure = targetGone && !blocked ? t('planning.error.targetGone') : alert ?? (unreadable && !busy ? t('planning.error.refused') : null)
  const zone = sprint.timeZone ?? browserZone()
  const now = useNow()
  const archiveInstant = archiveMode === 'AT' && archiveLocal ? localInputToInstant(archiveLocal, zone) : null
  const archivePast = archiveInstant !== null && Date.parse(archiveInstant) <= now
  const archiveReady = archiveMode !== 'AT' || (archiveInstant !== null && !archivePast)
  async function confirm() {
    const version = preview.data?.sprintVersion
    if (version === undefined || !archiveReady || targetGone) return
    const archive: SprintArchiveChoice = archiveMode === 'AT' && archiveInstant ? { mode: 'AT', at: archiveInstant } : { mode: archiveMode === 'IMMEDIATE' ? 'IMMEDIATE' : 'NONE' }
    const ok = await send(async () => {
      try {
        await api.sprintCommand(sprint.id, 'complete', version, keyFor({ version, target, archive }), target, archive)
      } catch (cause) {
        // Refused: the version or the Sprints to carry to are not what the dialog shows. The next press is on what is so now.
        if (isApiError(cause) && cause.status >= 400 && cause.status < 500) await preview.refetch()
        if (noAnswer(cause)) setFirst((was) => was ?? chosen)
        throw cause
      }
    })
    if (ok) close()
  }
  return (
    <TypedDialog open title={t('planning.close.title', { name: sprint.name })} onClose={onDone}>
      {preview.isPending && !blocked ? <p className="hint" role="status">{t('loading')}</p> : null}
      {preview.isError && !unreadable && !blocked && !busy ? <QueryError query={preview} message={noAnswer(preview.error) ? t('draft.readFailed') : failureText(t, preview.error)} compact /> : null}
      {preview.data ? null : <DialogFailure text={failure} />}
      {preview.data ? (
        <div className="view-form close-form">
          <p className="close-counts" role="status">
            {t('planning.close.counts', { done: preview.data.done.length, canceled: preview.data.canceled.length, unfinished: preview.data.unfinished.length })}
          </p>
          {preview.data.unfinished.length > 0 ? (
            <ul className="close-list">
              {preview.data.unfinished.map((ticket) => (
                <li key={ticket.id}><small className="ticket-key">{ticket.key}</small> {ticket.title}</li>
              ))}
            </ul>
          ) : null}
          <fieldset className="filter-group" disabled={busy}>
            <legend>{t('planning.close.where')}</legend>
            <label className="filter-choice">
              <input type="radio" name="carry" checked={target === null} onChange={() => setChoice(null)} />
              <span>{t('planning.close.backlog')}</span>
            </label>
            {preview.data.targets.map((item) => (
              <label key={item.id} className="filter-choice">
                <input type="radio" name="carry" checked={target === item.id} onChange={() => setChoice(item.id)} />
                <span>{item.name}{item.id === preview.data.defaultTargetId ? ` (${t('planning.close.next')})` : ''}</span>
              </label>
            ))}
          </fieldset>
          <small className="field-hint">{t('planning.close.note')}</small>
          <fieldset className="filter-group" disabled={busy}>
            <legend>{t('planning.close.archive')}</legend>
            {(['NONE', 'IMMEDIATE', 'AT'] as const).map((mode) => (
              <label key={mode} className="filter-choice">
                <input type="radio" name="archive" checked={archiveMode === mode} onChange={() => setArchiveMode(mode)} />
                <span>{t(`planning.close.archive.${mode === 'AT' ? 'at' : mode === 'NONE' ? 'none' : 'immediate'}`)}</span>
              </label>
            ))}
            {archiveMode === 'AT' ? (
              <label className="field">
                <span>{t('planning.close.archive.when', { zone })}</span>
                <input type="datetime-local" value={archiveLocal} onChange={(event) => setArchiveLocal(event.target.value)} />
              </label>
            ) : null}
            {archivePast ? <small className="form-error" role="alert">{t('planning.close.archive.past')}</small> : null}
            <small className="field-hint">{t('planning.close.archive.note')}</small>
          </fieldset>
          <div className="dialog-actions">
            <DialogFailure text={failure} />
            <Button type="button" variant="secondary" onClick={onDone}>{t('goBack')}</Button>
            <Button type="button" variant="danger" disabled={off || unreadable || targetGone || !archiveReady} onClick={() => void confirm()}>{t('planning.close.confirm')}</Button>
          </div>
        </div>
      ) : null}
    </TypedDialog>
  )
}

// ---- Milestones ---------------------------------------------------------------------------
