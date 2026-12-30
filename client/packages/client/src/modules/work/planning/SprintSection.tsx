import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useIsMobile } from '../../../design/useIsMobile'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import type { ProjectPlanning, Sprint, SprintOutcome, SprintResult } from '@penfii/contracts'
import { api } from '../../../api'
import { Badge, Button } from '../../../design/ui'
import { useI18n } from '../../../i18n/I18nProvider'
import { queryKeys } from '../../../data/queryKeys'
import { queries } from '../../../data/queries'
import { ListLayout } from '../ListLayout'
import { useTicketPanel } from '../panelParam'
import { SprintReportPanel, SprintSummaryStrip, VelocityPanel } from '../ReportPanels'
import { useNow } from '../../../ui/useNow'
import { ShortMarkdownEdit } from '../../markdown-editor/ShortEdit'
import { browserZone, formatZoned, instantToLocalInput, localInputToInstant } from '../zonedTime'
import { buildSections, defaultDefinition, emptyFilter } from '../viewModel'
import { useSession } from '../../identity/useSession'
import { keptEditBase } from '../../../app/keptEdit'
import { planningScope } from '../../../app/unsent'
import { QueryError, lostRead } from '../../../ui/QueryError'
import { SHORT_TEXT_MAX, type Run, useShortWrite, useProjectRows, useRowStateChange, StateRefusals, labelSet } from './shared'
import { SprintCancelDialog, SprintCreateDialog, SprintStartDialog, CloseDialog } from './SprintDialogs'
import { PlanningDeleteDialog } from './DeleteDialog'
import type { Command } from './command'
import { noAnswer } from '../../../ui/lostAnswer'

export function SprintSection({ projectId, workspaceId, planning, run, command, detail }: { projectId: string; workspaceId: string; planning: ProjectPlanning; run: Run; command: Command; detail: Sprint | null }) {
  const { t } = useI18n()
  const manage = planning.canManage
  const mobile = useIsMobile()
  const [params, setParams] = useSearchParams()
  // On a phone a Sprint opens as its own screen (a pushed history entry), not as a section inside the list.
  const openDetail = mobile ? (sprint: Sprint) => { const next = new URLSearchParams(params); next.set('sprintDetail', sprint.id); setParams(next) } : undefined
  const [creating, setCreating] = useState(false)
  const [closing, setClosing] = useState<Sprint | null>(null)
  const [canceling, setCanceling] = useState<Sprint | null>(null)
  const [starting, setStarting] = useState<Sprint | null>(null)
  const [removing, setRemoving] = useState<Sprint | null>(null)
  // A dialog works on the Sprint as the plan holds it now, not as it was when the dialog was opened; undefined when it is gone.
  const now = (opened: Sprint) => planning.sprints.find((sprint) => sprint.id === opened.id)
  const activeSprint = planning.sprints.find((sprint) => sprint.state === 'ACTIVE') ?? null
  // The next Sprint begins the day after the latest one ends.
  const lastEnd = planning.sprints.reduce<string>((latest, sprint) => (sprint.endsOn > latest ? sprint.endsOn : latest), '')

  const shown = detail ? [detail] : planning.sprints
  const open = shown.filter((sprint) => sprint.state === 'PLANNED' || sprint.state === 'ACTIVE')
  const ended = shown.filter((sprint) => sprint.state === 'COMPLETED' || sprint.state === 'CANCELED')
  return (
    <div className="planning-body">
      {detail ? null : <VelocityPanel projectId={projectId} />}
      {shown.length === 0 ? <p className="hint" data-empty="sprints">{t(manage ? 'planning.sprint.empty' : 'planning.sprint.emptyReadOnly')}</p> : null}
      {/* One keyed list: a Sprint that ends moves below the heading without losing what is being typed in it. */}
      {[
        ...open.map((sprint) => (
          <SprintCard key={sprint.id} sprint={sprint} projectId={projectId} workspaceId={workspaceId} manage={manage} run={run} activeSprint={activeSprint} onStart={() => setStarting(sprint)} onClose={() => setClosing(sprint)} onCancel={() => setCanceling(sprint)} onRemove={() => setRemoving(sprint)} onDetail={openDetail} detail={detail !== null} />
        )),
        ended.length > 0 ? <h3 key="ended" className="planning-ended">{t('planning.sprint.ended')}</h3> : null,
        ...ended.map((sprint) => (
          <SprintCard key={sprint.id} sprint={sprint} projectId={projectId} workspaceId={workspaceId} manage={manage} run={run} activeSprint={activeSprint} onStart={() => undefined} onClose={() => undefined} onCancel={() => undefined} onRemove={() => setRemoving(sprint)} onDetail={openDetail} detail={detail !== null} />
        )),
      ]}
      {detail ? null : <small className="field-hint">{t('planning.sprint.hint')}</small>}
      {manage && !detail ? <Button type="button" onClick={() => setCreating(true)}>{t('planning.sprint.new')}</Button> : null}
      {creating ? <SprintCreateDialog projectId={projectId} planning={planning} startsAfter={lastEnd} command={command} onDone={() => setCreating(false)} /> : null}
      {starting ? <SprintStartDialog opened={starting} sprint={now(starting)} manage={manage} workspaceId={workspaceId} command={command} onDone={() => setStarting(null)} /> : null}
      {closing ? <CloseDialog opened={closing} sprint={now(closing)} manage={manage} command={command} onDone={() => setClosing(null)} /> : null}
      {removing ? <PlanningDeleteDialog kind="sprints" item={now(removing) ?? removing} gone={!now(removing)} manage={manage} targets={(now(removing) ?? removing).state === 'PLANNED' ? planning.sprints.filter((item) => item.id !== removing.id && (item.state === 'PLANNED' || item.state === 'ACTIVE')) : []} command={command} onDone={() => setRemoving(null)} /> : null}
      {canceling ? <SprintCancelDialog opened={canceling} sprint={now(canceling)} manage={manage} command={command} onDone={() => setCanceling(null)} /> : null}
    </div>
  )
}

function SprintCard({ sprint, projectId, workspaceId, manage, run, activeSprint, onStart, onClose, onCancel, onRemove, onDetail, detail = false }: { sprint: Sprint; projectId: string; workspaceId: string; manage: boolean; run: Run; activeSprint: Sprint | null; onStart: () => void; onClose: () => void; onCancel: () => void; onRemove: () => void; onDetail?: (sprint: Sprint) => void; detail?: boolean }) {
  const keptBase = keptEditBase(useSession().data?.id, 'sprint-goal', sprint.id)
  const { t } = useI18n()
  const writes = useShortWrite(projectId)
  const [open, setOpen] = useState(sprint.state === 'ACTIVE')
  // A phone shows the tickets on the Sprint's own screen; the list keeps one summary card per Sprint.
  const expanded = detail || (!onDetail && open)
  const isOpen = sprint.state === 'PLANNED' || sprint.state === 'ACTIVE'
  return (
    <article className={`planning-item sprint-card state-${sprint.state.toLowerCase()}`}>
      <div className="planning-item-main">
        <strong>{sprint.name}</strong>
        <Badge tone={sprint.state === 'ACTIVE' ? 'accent' : 'neutral'}>{t(`planning.sprint.state.${sprint.state}`)}</Badge>
        <small>{sprint.startsOn} – {sprint.endsOn}</small>
        {sprint.timeZone && sprint.estimateUnit ? <small className="sprint-basis">{t('planning.sprint.zoneUnit', { zone: sprint.timeZone, unit: t(`work.estimate.unit.${sprint.estimateUnit}`) })}</small> : null}
        {detail ? null : (
          <button type="button" className="btn btn-ghost" aria-expanded={onDetail ? undefined : expanded} onClick={() => (onDetail ? onDetail(sprint) : setOpen((value) => !value))}>
            {/* An ended Sprint opens its final report (burndown, scope changes, results per ticket): say so (PR-12). */}
            {isOpen
              ? (expanded ? t('planning.sprint.hideTickets') : t('planning.sprint.showTickets'))
              : (expanded ? t('planning.sprint.hideReport') : t('planning.sprint.showReport'))}
          </button>
        )}
        {/* The Tickets of an ended Sprint are in its report: the Board of current assignments would be empty. */}
        {isOpen ? <Link className="btn btn-ghost" to={`/w/${workspaceId}/projects/${projectId}/work?sprint=${sprint.id}&layout=board`}>{t('planning.sprint.board')}</Link> : null}
      </div>
      <ShortMarkdownEdit
        value={sprint.goal}
        version={sprint.version}
        label={t('planning.sprint.goal')}
        canEdit={manage && isOpen}
        maxChars={SHORT_TEXT_MAX}
        empty={t('planning.sprint.goalEmpty')}
        editLabel={t('planning.sprint.goalEdit')}
        save={(goal, expectedVersion) => writes.write(() => api.updateSprint(sprint.id, { expectedVersion, goal }))}
        reread={async () => { const latest = (await writes.planning()).sprints.find((item) => item.id === sprint.id)!; return { value: latest.goal, version: latest.version } }}
        kept={{ base: keptBase, part: 'goal' }}
        unsent={{ scope: planningScope(projectId, sprint.id), part: 'body' }}
        errorText={(cause) => t(noAnswer(cause) ? 'lost.save' : 'planning.sprint.goalFailed')}
      />
      {sprint.state === 'ACTIVE' ? <SprintSummaryStrip sprint={sprint} /> : null}
      {manage && isOpen ? (
        <div className="planning-actions">
          {sprint.state === 'PLANNED' ? (
            <Button type="button" variant="secondary" disabled={activeSprint !== null} aria-describedby={activeSprint ? `start-blocked-${sprint.id}` : undefined} onClick={onStart}>{t('planning.sprint.start')}</Button>
          ) : null}
          {sprint.state === 'PLANNED' && activeSprint ? <small id={`start-blocked-${sprint.id}`} className="field-hint">{t('planning.sprint.startBlocked', { name: activeSprint.name })}</small> : null}
          {sprint.state === 'ACTIVE' ? <Button type="button" variant="secondary" onClick={onClose}>{t('planning.sprint.complete')}</Button> : null}
          <Button type="button" variant="ghost" onClick={onCancel}>{t('planning.sprint.cancel')}</Button>
        </div>
      ) : null}
      {manage ? (
        <div className="planning-actions">
          <Button type="button" variant="ghost" onClick={onRemove} disabled={sprint.state === 'ACTIVE' || sprint.state === 'COMPLETED'}>{t('planning.delete.action')}</Button>
          {sprint.state === 'ACTIVE' || sprint.state === 'COMPLETED' ? <small className="field-hint">{t(sprint.state === 'ACTIVE' ? 'planning.delete.active' : 'planning.delete.completed')}</small> : null}
        </div>
      ) : null}
      {sprint.state === 'COMPLETED' ? <SprintArchiveNote sprint={sprint} manage={manage} /> : null}
      {expanded && sprint.state !== 'PLANNED' ? <SprintReportPanel sprint={sprint} /> : null}
      {expanded ? (isOpen ? <OpenSprintList sprint={sprint} projectId={projectId} workspaceId={workspaceId} manage={manage} run={run} /> : <ClosedSprintResults sprint={sprint} />) : null}
    </article>
  )
}

/** A PLANNED or ACTIVE Sprint: the Work dataset with a fixed Sprint filter, as a List. */
function OpenSprintList({ sprint, projectId, workspaceId, manage, run }: { sprint: Sprint; projectId: string; workspaceId: string; manage: boolean; run: Run }) {
  const { t } = useI18n()
  const { board, tickets } = useProjectRows(projectId, workspaceId)
  const { selectedId, open } = useTicketPanel()
  const [pick, setPick] = useState('')
  const states = useRowStateChange(projectId)
  const results = useQuery(queries.sprintResults(sprint.id))
  if (!board) return <p className="hint" role="status">{t('loading')}</p>
  const definition = { ...defaultDefinition(), group: 'STATUS' as const, filter: { ...emptyFilter(), sprintIds: [sprint.id] } }
  const sections = buildSections(tickets, definition, { states: board.states, labels: labelSet(t) })
  const backlog = tickets.filter((ticket) => ticket.hierarchyKind === 'TASK' && ticket.sprint === null && ticket.stateCategory !== 'DONE' && ticket.stateCategory !== 'CANCELED')
  const added = new Set(results.data?.results.filter((row) => !row.inBaseline).map((row) => row.ticket.id) ?? [])
  const baseline = results.data?.baselineCount
  return (
    <div className="sprint-tickets">
      {baseline != null ? <small className="field-hint">{t('planning.sprint.baseline', { count: baseline, added: added.size })}</small> : null}
      {sections.length === 0 ? <p className="hint">{t('planning.sprint.noTickets')}</p> : null}
      <StateRefusals refusals={states.refusals} />
      <ListLayout
        sections={sections}
        selectedId={selectedId}
        compact
        wide={false}
        states={board.states}
        busy={states.busy}
        canEdit={() => board.canEdit}
        onOpen={open}
        onState={states.change}
      />
      {manage && backlog.length > 0 ? (
        <div className="dep-add">
          <select aria-label={t('planning.sprint.addPick')} value={pick} onChange={(event) => setPick(event.target.value)}>
            <option value="">{t('planning.sprint.addPick')}</option>
            {backlog.map((ticket) => (
              <option key={ticket.id} value={ticket.id}>{ticket.key} · {ticket.title}</option>
            ))}
          </select>
          <Button type="button" variant="secondary" disabled={!pick} onClick={() => void run(() => api.assignSprint(pick, sprint.id, newIdempotencyKey())).then((ok) => ok && setPick(''))}>{t('planning.sprint.add')}</Button>
        </div>
      ) : null}
    </div>
  )
}

const OUTCOME_ORDER: SprintOutcome[] = ['DONE', 'NOT_DONE', 'CANCELED', 'REMOVED']

/** An ended Sprint: each Task with how it left, built from the recorded participation. */
function ClosedSprintResults({ sprint }: { sprint: Sprint }) {
  const { t } = useI18n()
  const { open } = useTicketPanel()
  const results = useQuery(queries.sprintResults(sprint.id))
  if (results.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(results) || !results.data) return <QueryError query={results} message={t('draft.readFailed')} compact />
  const rows = results.data.results
  const count = (outcome: SprintOutcome) => rows.filter((row) => row.outcome === outcome).length
  return (
    <div className="sprint-results">
      <p className="sprint-summary" role="status">
        {OUTCOME_ORDER.map((outcome) => t('planning.results.count', { label: t(`planning.outcome.${outcome}`), count: count(outcome) })).join(' · ')}
        {results.data.baselineCount != null ? ` · ${t('planning.results.baseline', { count: results.data.baselineCount })}` : ''}
      </p>
      {rows.length === 0 ? <p className="hint">{t('planning.sprint.noTickets')}</p> : null}
      <ul className="list-rows">
        {rows.map((row) => (
          <li key={row.ticket.id} className="list-row">
            <button type="button" className="list-row-open" aria-label={t('work.board.openTicket', { key: row.ticket.key })} onClick={() => open(row.ticket.id)}>
              <small className="ticket-key">{row.ticket.key}</small>
              <strong className="list-row-title">{row.ticket.title}</strong>
            </button>
            <span className="list-row-meta">
              <OutcomeChip row={row} />
              {!row.inBaseline ? <span className="where-chip">{t('planning.results.added')}</span> : null}
              {row.carriedFrom ? <span className="where-chip">{t('planning.results.from', { name: row.carriedFrom.name })}</span> : null}
              {row.needsNextAssignment ? <span className="blocked-chip">{t('planning.results.needsNext')}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function OutcomeChip({ row }: { row: SprintResult }) {
  const { t } = useI18n()
  if (row.outcome === null) return <span className="state-chip">{t('planning.outcome.UNKNOWN')}</span>
  const label = t(`planning.outcome.${row.outcome}`)
  return (
    <span className={`state-chip outcome-${row.outcome.toLowerCase()}`}>
      {label}
      {row.carriedTo ? ` → ${row.carriedTo.name}` : ''}
    </span>
  )
}

/** The archive scheduled when a Sprint was completed: when it runs, what it did, and (for an admin) change or cancel it. */
function SprintArchiveNote({ sprint, manage }: { sprint: Sprint; manage: boolean }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const schedule = useQuery(queries.sprintArchiveSchedule(sprint.id))
  const [editing, setEditing] = useState(false)
  const [local, setLocal] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<false | 'lost.done' | 'planning.archive.error'>(false)
  const zone = schedule.data?.timeZone ?? sprint.timeZone ?? browserZone()
  const now = useNow()
  const data = schedule.data
  if (!data) return null
  const instant = editing && local ? localInputToInstant(local, zone) : null
  const future = instant !== null && Date.parse(instant) > now

  async function change(action: () => Promise<unknown>) {
    setBusy(true)
    setFailed(false)
    try {
      await action()
      setEditing(false)
      await queryClient.invalidateQueries({ queryKey: queryKeys.sprintArchiveSchedule(sprint.id) })
    } catch (cause) {
      setFailed(noAnswer(cause) ? 'lost.done' : 'planning.archive.error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sprint-archive-note" role="status">
      {data.state === 'SCHEDULED' ? <span>{t('planning.archive.scheduled', { when: formatZoned(data.dueAt, zone, locale) })}</span> : null}
      {data.state === 'DONE' ? <span>{t('planning.archive.done', { archived: data.archivedCount ?? 0, skipped: data.skippedCount ?? 0 })}</span> : null}
      {data.state === 'CANCELED' ? <span>{t('planning.archive.canceled')}</span> : null}
      {manage && data.state === 'SCHEDULED' ? (
        editing ? (
          <>
            <input type="datetime-local" aria-label={t('planning.close.archive.when', { zone })} value={local} onChange={(event) => setLocal(event.target.value)} />
            <Button type="button" disabled={busy || !future} onClick={() => void change(() => api.rescheduleSprintArchive(sprint.id, data.version, instant ?? ''))}>{t('planning.archive.save')}</Button>
            <Button type="button" variant="ghost" onClick={() => setEditing(false)}>{t('view.cancel')}</Button>
          </>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={() => { setLocal(instantToLocalInput(data.dueAt, zone)); setEditing(true) }}>{t('planning.archive.change')}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void change(() => api.cancelSprintArchive(sprint.id, data.version))}>{t('planning.archive.cancel')}</Button>
          </>
        )
      ) : null}
      {failed ? <small className="form-error" role="alert">{t(failed)}</small> : null}
    </div>
  )
}
