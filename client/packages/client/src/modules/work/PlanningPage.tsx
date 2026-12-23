import { useRef, useState, type FormEvent } from 'react'
import { TypedDialog } from '../../ui/TypedDialog'
import type { MessageKey } from '../../i18n/messages'
import { Link, useSearchParams } from 'react-router'
import { useIsMobile } from '../../design/useIsMobile'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import type { EstimateUnit, Milestone, ProjectPlanning, Sprint, SprintArchiveChoice, SprintOutcome, SprintResult } from '@penfii/contracts'
import { api } from '../../api'
import { Badge, Button, Dialog, Field, Tabs } from '../../design/ui'
import { notify } from '../../design/notices'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import { queryKeys } from '../../queryKeys'
import { queries } from '../../queries'
import { ListLayout } from './ListLayout'
import { useProjectLive } from './live'
import { useTicketPanel } from './panelParam'
import { moveErrorKey } from './moveErrors'
import { refreshTicket } from './refresh'
import { SprintReportPanel, SprintSummaryStrip, VelocityPanel, velocityAverage } from './ReportPanels'
import { errorCode } from './ticketModel'
import { useNow } from '../../ui/useNow'
import { ShortMarkdownEdit } from '../markdown-editor/ShortEdit'
import { ShortMarkdownField, ShortMarkdownView } from '../markdown-editor/ShortField'
import { shortLength, shortText } from '../markdown-editor/shortCount'
import { browserZone, formatZoned, instantToLocalInput, localInputToInstant, timeZones } from './zonedTime'
import { buildSections, defaultDefinition, emptyFilter, workTicketsFromBoard, type WorkTicket } from './viewModel'
import { afterOwnWrite } from './ownWrites'
import { CountedInput, focusFirstOver } from '../../ui/countedInput'
import { SHORT_NAME_MAX } from '../../ui/fieldLimits'
import { useProjectBoard } from './useProjectBoard'
import { isAccessRefusal } from '../../app/accessRefusal'
import { noteUnsent, planningScope, unsentTextsUnder, type UnsentText } from '../../app/unsent'
import { AccessEnded } from '../../ui/AccessEnded'

type Mode = 'sprints' | 'milestones'
type Failure = 'generic' | 'conflict' | 'state' | null

/**
 * Planning: the Sprints and Milestones of one Project. A Sprint's Tickets are a List of the Work
 * dataset with a fixed Sprint filter while it is open; once it ends they come from the recorded
 * participation instead, because the current assignments are gone by then. Closing never changes a
 * Ticket's State.
 */
export function PlanningPage(props: Parameters<typeof PlanningPageBody>[0]) {
  // The texts are a catalog part (`report`): nothing is drawn until they are in.
  return <CatalogPart name="report"><PlanningPageBody {...props} /></CatalogPart>
}

function PlanningPageBody({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<Mode>('sprints')
  const [search, setSearch] = useSearchParams()
  const mobile = useIsMobile()
  const [failure, setFailure] = useState<Failure>(null)
  const planning = useQuery(queries.projectPlanning(projectId))
  useProjectLive(projectId)

  const shown = shownAfterPlanning(projectId)
  const [, setDismissed] = useState(0)

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setFailure(null)
    try {
      // The Project socket's frame of this command does not read again what is read here after the answer.
      await afterOwnWrite(queryClient, shown, action)
      return true
    } catch (cause) {
      const code = errorCode(cause)
      setFailure(code === 'version_conflict' ? 'conflict' : code === 'invalid_sprint_state' ? 'state' : 'generic')
      return false
    }
  }

  const data = planning.data
  // Refused, or refused and being asked again: nothing of the plan, only what the person typed and did not save.
  if (planning.isError ? isAccessRefusal(planning.error) : !data && planning.dataUpdatedAt > 0) {
    // With text to show, the words are about the text, as on the screen that takes this one's place when the Project closes.
    const texts = unsentTextsUnder(planningScope(projectId, ''))
    return <AccessEnded title={t(texts.length > 0 ? 'planning.unsent.title' : 'draft.closed.title')} body={t(texts.length > 0 ? 'planning.unsent.body' : 'draft.closed.body')} texts={texts} />
  }
  if (!data) {
    return planning.isError ? <p className="board-error" role="alert">{t('planning.error.generic')}</p> : <p className="hint" role="status">{t('loading')}</p>
  }
  // Text that was being written for a Sprint or Milestone somebody else has deleted: its card is gone, the text is not.
  const present = new Set([...data.sprints, ...data.milestones].map((item) => planningScope(projectId, item.id)))
  const orphaned = unsentTextsUnder(planningScope(projectId, '')).filter((entry) => !present.has(entry.scope))
  const gone = orphaned.length > 0 ? <DeletedDrafts texts={orphaned} onClose={() => { orphaned.forEach((entry) => noteUnsent(entry.scope, entry.part, null)); setDismissed((count) => count + 1) }} /> : null
  const detailId = search.get('sprintDetail')
  const linkedSprint = data.sprints.find((sprint) => sprint.id === detailId)
  const detail = mobile ? linkedSprint ?? null : null
  if (detailId && !linkedSprint) {
    return (
      <div className="planning-body">
        {gone}
        <p role="status">{t('planning.delete.sprintUnavailable')}</p>
        <Button type="button" variant="secondary" onClick={() => setSearch((current) => {
          const updated = new URLSearchParams(current)
          updated.delete('sprintDetail')
          return updated
        }, { replace: true })}>{t('planning.delete.backToPlan')}</Button>
      </div>
    )
  }
  return (
    <div className="planning-page">
      {detail ? null : (
        <Tabs
          tabs={[
            { id: 'sprints', label: t('planning.tab.sprints') },
            { id: 'milestones', label: t('planning.tab.milestones') },
          ]}
          value={mode}
          onChange={(id) => setMode(id as Mode)}
        />
      )}
      {planning.isError ? <p className="board-error" role="alert">{t('draft.readFailed')}</p> : null}
      {failure ? <p className="board-error" role="alert">{t(failure === 'conflict' ? 'planning.error.conflict' : failure === 'state' ? 'planning.error.state' : 'planning.error.generic')}</p> : null}
      {gone}
      {!data.canManage ? <p className="board-note" role="note">{t('planning.readOnly')}</p> : null}
      {mode === 'sprints' || detail ? (
        <SprintSection projectId={projectId} workspaceId={workspaceId} planning={data} run={run} detail={detail} />
      ) : (
        <MilestoneSection projectId={projectId} workspaceId={workspaceId} planning={data} run={run} />
      )}
    </div>
  )
}

/** The most a Sprint goal or a Milestone description may hold, in characters (the server's limit). */
const SHORT_TEXT_MAX = 500

type Run = (action: () => Promise<unknown>) => Promise<boolean>

function DeletedDrafts({ texts, onClose }: { texts: UnsentText[]; onClose: () => void }) {
  const { t } = useI18n()
  return (
    <AccessEnded title={t('draft.gone.title')} body={t('draft.gone.body')} texts={texts}>
      <Button type="button" variant="secondary" onClick={onClose}>{t('close')}</Button>
    </AccessEnded>
  )
}

/** What a Sprint or Milestone command changes; read again after it, also when it was refused. */
function shownAfterPlanning(projectId: string) {
  return [
    queryKeys.projectPlanning(projectId),
    queryKeys.projectBoard(projectId),
    queryKeys.all.sprintResults,
    queryKeys.all.sprintReport,
    queryKeys.projectVelocity(projectId),
    queryKeys.projectStatusSummary(projectId),
    queryKeys.projectViews(projectId),
  ]
}

/** The writes of a Sprint goal or a Milestone description: the editor itself says that someone saved first. */
function useShortWrite(projectId: string) {
  const queryClient = useQueryClient()
  return {
    async write(action: () => Promise<unknown>): Promise<void | 'conflict'> {
      try {
        await afterOwnWrite(queryClient, shownAfterPlanning(projectId), action)
      } catch (cause) {
        if (errorCode(cause) === 'version_conflict') return 'conflict'
        throw cause
      }
    },
    planning: () => queryClient.fetchQuery({ ...queries.projectPlanning(projectId), staleTime: 0 }),
  }
}

/** The Project's Tickets as the rows List shows, loaded once for every list on the page. */
function useProjectRows(projectId: string, workspaceId: string) {
  const board = useProjectBoard(projectId)
  const space = useQuery(queries.space(workspaceId))
  const name = space.data?.projects.find((project) => project.id === projectId)?.name ?? ''
  const channels = new Map((space.data?.channels ?? []).filter((channel) => channel.projectId === projectId).map((channel) => [channel.id, channel.name]))
  return { board: board.data, tickets: board.data ? workTicketsFromBoard(board.data, name, channels) : [] }
}

function SprintSection({ projectId, workspaceId, planning, run, detail }: { projectId: string; workspaceId: string; planning: ProjectPlanning; run: Run; detail: Sprint | null }) {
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
      {creating ? <SprintCreateDialog projectId={projectId} startsAfter={lastEnd} run={run} onDone={() => setCreating(false)} /> : null}
      {starting ? <SprintStartDialog sprint={starting} workspaceId={workspaceId} run={run} onDone={() => setStarting(null)} /> : null}
      {closing ? <CloseDialog sprint={closing} run={run} onDone={() => setClosing(null)} /> : null}
      {removing ? <PlanningDeleteDialog kind="sprints" item={removing} targets={removing.state === 'PLANNED' ? planning.sprints.filter((item) => item.id !== removing.id && (item.state === 'PLANNED' || item.state === 'ACTIVE')) : []} run={run} onDone={() => setRemoving(null)} /> : null}
      <Dialog open={canceling !== null} title={t('planning.cancel.title')} onClose={() => setCanceling(null)}>
        {canceling ? (
          <div className="view-form">
            <p>{t('planning.cancel.body', { name: canceling.name })}</p>
            <div className="dialog-actions">
              <Button type="button" variant="secondary" data-autofocus onClick={() => setCanceling(null)}>{t('goBack')}</Button>
              <Button type="button" variant="danger" onClick={() => void run(() => api.sprintCommand(canceling.id, 'cancel', canceling.version, newIdempotencyKey())).then(() => setCanceling(null))}>{t('planning.sprint.cancel')}</Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </div>
  )
}

function SprintCard({ sprint, projectId, workspaceId, manage, run, activeSprint, onStart, onClose, onCancel, onRemove, onDetail, detail = false }: { sprint: Sprint; projectId: string; workspaceId: string; manage: boolean; run: Run; activeSprint: Sprint | null; onStart: () => void; onClose: () => void; onCancel: () => void; onRemove: () => void; onDetail?: (sprint: Sprint) => void; detail?: boolean }) {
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
        <Link className="btn btn-ghost" to={`/w/${workspaceId}/projects/${projectId}/work?sprint=${sprint.id}&layout=board`}>{t('planning.sprint.board')}</Link>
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
        unsent={{ scope: planningScope(projectId, sprint.id), part: 'body' }}
        errorText={() => t('planning.sprint.goalFailed')}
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

/**
 * A State change from a Sprint or Milestone list. A row waits for its own request (a second pick on it is ignored) while
 * the other rows stay usable. A refused change leaves the row in the State the server holds and says why, naming the
 * Ticket, until that row is changed again; each row keeps its own message.
 */
function useRowStateChange(projectId: string) {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState<Set<string>>(() => new Set())
  const [refusals, setRefusals] = useState<Map<string, { key: string; reason: MessageKey }>>(() => new Map())
  const without = <T,>(items: Map<string, T>, id: string) => {
    const next = new Map(items)
    next.delete(id)
    return next
  }
  async function change(ticket: WorkTicket, stateId: string) {
    if (busy.has(ticket.id)) return
    setBusy((items) => new Set(items).add(ticket.id))
    setRefusals((items) => without(items, ticket.id))
    try {
      await api.changeTicketStatus(ticket.id, { expectedRevision: ticket.revisionNo, statusId: stateId }, newIdempotencyKey())
    } catch (cause) {
      setRefusals((items) => new Map(items).set(ticket.id, { key: ticket.key, reason: moveErrorKey(cause) }))
    } finally {
      setBusy((items) => {
        const next = new Set(items)
        next.delete(ticket.id)
        return next
      })
      await refreshTicket(queryClient, ticket.id, projectId).catch(() => undefined)
    }
  }
  return { busy, refusals, change: (ticket: WorkTicket, stateId: string) => void change(ticket, stateId) }
}

function StateRefusals({ refusals }: { refusals: Map<string, { key: string; reason: MessageKey }> }) {
  const { t } = useI18n()
  return (
    <div role="alert" className="planning-refusals">
      {[...refusals.entries()].map(([id, refusal]) => (
        <p key={id} className="board-error" data-ticket={id}>{t('planning.stateRefused', { key: refusal.key, reason: t(refusal.reason) })}</p>
      ))}
    </div>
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
      {baseline != null ? <small className="field-hint">{t('planning.sprint.baseline', { count: String(baseline), added: String(added.size) })}</small> : null}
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

function labelSet(t: ReturnType<typeof useI18n>['t']) {
  return {
    unassigned: t('view.group.none'),
    noPriority: t('view.group.noPriority'),
    backlog: t('view.group.backlog'),
    priority: (value: string) => t(`work.priority.${value as 'LOW'}`),
    category: (value: 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE' | 'CANCELED') => t(`work.category.${value}`),
    noMilestone: t('view.group.noMilestone'),
    noLabel: t('view.group.noLabel'),
  }
}

const OUTCOME_ORDER: SprintOutcome[] = ['DONE', 'NOT_DONE', 'CANCELED', 'REMOVED']

/** An ended Sprint: each Task with how it left, built from the recorded participation. */
function ClosedSprintResults({ sprint }: { sprint: Sprint }) {
  const { t } = useI18n()
  const { open } = useTicketPanel()
  const results = useQuery(queries.sprintResults(sprint.id))
  if (results.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (results.isError) return <p className="board-error" role="alert">{t('planning.error.generic')}</p>
  const rows = results.data.results
  const count = (outcome: SprintOutcome) => rows.filter((row) => row.outcome === outcome).length
  return (
    <div className="sprint-results">
      <p className="sprint-summary" role="status">
        {OUTCOME_ORDER.map((outcome) => t('planning.results.count', { label: t(`planning.outcome.${outcome}`), count: String(count(outcome)) })).join(' · ')}
        {results.data.baselineCount != null ? ` · ${t('planning.results.baseline', { count: String(results.data.baselineCount) })}` : ''}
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

function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

const DURATIONS = [1, 2, 3, 4] as const

/** Create a Sprint: the start follows the previous Sprint, the end follows the chosen length and can still be edited. */
function SprintCreateDialog({ projectId, startsAfter, run, onDone }: { projectId: string; startsAfter: string; run: Run; onDone: () => void }) {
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
  const [busy, setBusy] = useState(false)
  const keyFor = useRetryKey()
  const backwards = starts !== '' && ends !== '' && ends < starts
  const ready = name.trim() !== '' && starts !== '' && ends !== '' && !backwards && shortLength(goal) <= SHORT_TEXT_MAX

  async function create(event: FormEvent) {
    event.preventDefault()
    if (focusFirstOver(event.currentTarget)) return
    if (!ready || busy) return
    setBusy(true)
    const body = { name: name.trim(), ...(shortText(goal) ? { goal: shortText(goal) } : {}), startsOn: starts, endsOn: ends, ...(zone.trim() ? { timeZone: zone.trim() } : {}), ...(unit ? { estimateUnit: unit } : {}) }
    const ok = await run(() => api.createSprint(projectId, body, keyFor(body)))
    setBusy(false)
    if (ok) onDone()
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
              {DURATIONS.map((count) => <option key={count} value={count}>{t('planning.sprint.weeks', { count: String(count) })}</option>)}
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
          <Button type="button" variant="secondary" onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="submit" disabled={!ready || busy}>{t('planning.sprint.create')}</Button>
        </div>
      </form>
    </TypedDialog>
  )
}

function SprintStartDialog({ sprint, workspaceId, run, onDone }: { sprint: Sprint; workspaceId: string; run: Run; onDone: () => void }) {
  const { t } = useI18n()
  const { tickets } = useProjectRows(sprint.projectId, workspaceId)
  const velocity = useQuery(queries.projectVelocity(sprint.projectId))
  const included = tickets.filter((ticket) => ticket.hierarchyKind === 'TASK' && ticket.sprint?.id === sprint.id)
  const unit = sprint.estimateUnit
  const estimated = included.filter((ticket) => ticket.estimate && (!unit || unit === 'NONE' || ticket.estimate.unit === unit))
  const estimate = !unit || unit === 'NONE'
    ? String(included.length)
    : String(Math.round(estimated.reduce((sum, ticket) => sum + Number(ticket.estimate?.value ?? 0), 0) * 10) / 10)
  const average = velocity.data ? velocityAverage(velocity.data.sprints) : null
  const [busy, setBusy] = useState(false)
  async function start() {
    if (busy) return
    setBusy(true)
    const ok = await run(() => api.sprintCommand(sprint.id, 'start', sprint.version, newIdempotencyKey()))
    setBusy(false)
    if (ok) onDone()
  }
  return (
    <Dialog open title={t('planning.start.title', { name: sprint.name })} onClose={onDone}>
      <div className="view-form">
        <p>{sprint.startsOn} – {sprint.endsOn}</p>
        {sprint.goal ? <ShortMarkdownView source={sprint.goal} /> : null}
        <p>{unit && unit !== 'NONE'
          ? t('planning.start.included', { count: String(included.length), estimate: t(`report.unit.${unit}`, { value: estimate }) })
          : t('planning.start.includedCount', { count: String(included.length) })}</p>
        <p className="hint">{average === null ? t('planning.start.noAverage') : t('planning.start.average', { average: unit && unit !== 'NONE' ? t(`report.unit.${unit}`, { value: String(average) }) : String(average) })}</p>
        <small className="field-hint">{t('planning.start.note')}</small>
        <div className="dialog-actions">
          <Button type="button" variant="secondary" onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="button" disabled={busy} onClick={() => void start()}>{t('planning.sprint.start')}</Button>
        </div>
      </div>
    </Dialog>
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
  const [failed, setFailed] = useState(false)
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
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sprint-archive-note" role="status">
      {data.state === 'SCHEDULED' ? <span>{t('planning.archive.scheduled', { when: formatZoned(data.dueAt, zone, locale) })}</span> : null}
      {data.state === 'DONE' ? <span>{t('planning.archive.done', { archived: String(data.archivedCount ?? 0), skipped: String(data.skippedCount ?? 0) })}</span> : null}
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
      {failed ? <small className="form-error" role="alert">{t('planning.archive.error')}</small> : null}
    </div>
  )
}

/** The one decision of closing: where the unfinished Tasks go. The preview is the place to turn back. */
function CloseDialog({ sprint, run, onDone }: { sprint: Sprint; run: Run; onDone: () => void }) {
  const { t } = useI18n()
  const [choice, setChoice] = useState<string | null | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  // Not read while the Sprint is being completed: the server refuses a preview of a Sprint that is over (PFI-258).
  const preview = useQuery({ ...queries.sprintPreview(sprint.id), gcTime: 0, enabled: !busy })
  const target = choice === undefined ? (preview.data?.defaultTargetId ?? null) : choice
  const zone = sprint.timeZone ?? browserZone()
  const [archiveMode, setArchiveMode] = useState<'NONE' | 'IMMEDIATE' | 'AT'>('NONE')
  const [archiveLocal, setArchiveLocal] = useState('')
  const now = useNow()
  const archiveInstant = archiveMode === 'AT' && archiveLocal ? localInputToInstant(archiveLocal, zone) : null
  const archivePast = archiveInstant !== null && Date.parse(archiveInstant) <= now
  const archiveReady = archiveMode !== 'AT' || (archiveInstant !== null && !archivePast)
  async function confirm() {
    if (!preview.data || busy || !archiveReady) return
    setBusy(true)
    const archive: SprintArchiveChoice = archiveMode === 'AT' && archiveInstant ? { mode: 'AT', at: archiveInstant } : { mode: archiveMode === 'IMMEDIATE' ? 'IMMEDIATE' : 'NONE' }
    const ok = await run(() => api.sprintCommand(sprint.id, 'complete', preview.data.sprintVersion, newIdempotencyKey(), target, archive))
    if (ok) onDone()
    else setBusy(false)
  }
  return (
    <TypedDialog open title={t('planning.close.title', { name: sprint.name })} onClose={onDone}>
      {preview.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {preview.isError ? <p className="board-error" role="alert">{t('planning.error.generic')}</p> : null}
      {preview.data ? (
        <div className="view-form close-form">
          <p className="close-counts" role="status">
            {t('planning.close.counts', { done: String(preview.data.done.length), canceled: String(preview.data.canceled.length), unfinished: String(preview.data.unfinished.length) })}
          </p>
          {preview.data.unfinished.length > 0 ? (
            <ul className="close-list">
              {preview.data.unfinished.map((ticket) => (
                <li key={ticket.id}><small className="ticket-key">{ticket.key}</small> {ticket.title}</li>
              ))}
            </ul>
          ) : null}
          <fieldset className="filter-group">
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
          <fieldset className="filter-group">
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
            <Button type="button" variant="secondary" onClick={onDone}>{t('goBack')}</Button>
            <Button type="button" variant="danger" disabled={busy || !archiveReady} onClick={() => void confirm()}>{t('planning.close.confirm')}</Button>
          </div>
        </div>
      ) : null}
    </TypedDialog>
  )
}

// ---- Milestones ---------------------------------------------------------------------------

function MilestoneSection({ projectId, workspaceId, planning, run }: { projectId: string; workspaceId: string; planning: ProjectPlanning; run: Run }) {
  const { t } = useI18n()
  const manage = planning.canManage
  const [creating, setCreating] = useState(false)
  const [removing, setRemoving] = useState<Milestone | null>(null)
  return (
    <div className="planning-body">
      {/* Made the way a Sprint is made: a button at the top that opens a dialog (PR-12). */}
      {manage ? <div className="planning-head-actions"><Button type="button" onClick={() => setCreating(true)}>{t('planning.milestone.new')}</Button></div> : null}
      {creating ? <MilestoneCreateDialog projectId={projectId} run={run} onDone={() => setCreating(false)} /> : null}
      {removing ? <PlanningDeleteDialog kind="milestones" item={removing} targets={planning.milestones.filter((item) => item.state === 'OPEN')} run={run} onDone={() => setRemoving(null)} /> : null}
      {planning.milestones.length === 0 ? <p className="hint" data-empty="milestones">{t(manage ? 'planning.milestone.empty' : 'planning.milestone.emptyReadOnly')}</p> : null}
      {planning.milestones.map((milestone) => (
        <MilestoneCard key={milestone.id} milestone={milestone} projectId={projectId} workspaceId={workspaceId} manage={manage} run={run} onRemove={() => setRemoving(milestone)} />
      ))}
      <small className="field-hint">{t('planning.milestone.hint')}</small>
    </div>
  )
}

/**
 * The Idempotency-Key of a create form: a retry of the same content reuses it, so a request whose answer was lost does not
 * create twice (PFI-215); changed content is a new request. The dialog closes on success, which forgets the key.
 */
function useRetryKey(): (body: object) => string {
  const sent = useRef<{ signature: string; key: string } | null>(null)
  return (body) => {
    const signature = JSON.stringify(body)
    if (sent.current?.signature !== signature) sent.current = { signature, key: newIdempotencyKey() }
    return sent.current.key
  }
}

function MilestoneCreateDialog({ projectId, run, onDone }: { projectId: string; run: Run; onDone: () => void }) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [target, setTarget] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const keyFor = useRetryKey()

  async function create(event: FormEvent) {
    event.preventDefault()
    if (focusFirstOver(event.currentTarget)) return
    if (!name.trim() || busy || shortLength(description) > SHORT_TEXT_MAX) return
    setBusy(true)
    const body = { name: name.trim(), ...(shortText(description) ? { description: shortText(description) } : {}), targetOn: target || null }
    const ok = await run(() => api.createMilestone(projectId, body, keyFor(body)))
    setBusy(false)
    if (ok) onDone()
  }
  return (
    <TypedDialog open title={t('planning.milestone.new')} onClose={onDone}>
      <form className="view-form planning-form" onSubmit={(event) => void create(event)}>
        <Field label={t('planning.milestone.name')} limit={{ value: name, max: SHORT_NAME_MAX }}><input autoFocus value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <div className="field">
          <span className="field-label">{t('planning.milestone.description')}</span>
          <ShortMarkdownField label={t('planning.milestone.description')} value={description} maxChars={SHORT_TEXT_MAX} onChange={setDescription} />
        </div>
        <label className="field planning-target"><span>{t('planning.milestone.target')}</span><input type="date" value={target} onChange={(event) => setTarget(event.target.value)} /></label>
        <div className="dialog-actions">
          <Button type="button" variant="secondary" onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="submit" disabled={!name.trim() || busy}>{t('planning.milestone.create')}</Button>
        </div>
      </form>
    </TypedDialog>
  )
}

function daySpan(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}

function localDay(iso: string): string {
  const date = new Date(iso)
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function MilestoneCard({ milestone, projectId, workspaceId, manage, run, onRemove }: { milestone: Milestone; projectId: string; workspaceId: string; manage: boolean; run: Run; onRemove: () => void }) {
  const { t } = useI18n()
  const { tickets } = useProjectRows(projectId, workspaceId)
  const now = useNow()
  const [expanded, setExpanded] = useState(false)
  const writes = useShortWrite(projectId)
  const setState = (state: Milestone['state']) => void run(() => api.updateMilestone(milestone.id, { expectedVersion: milestone.version, state }))
  const linked = tickets.filter((ticket) => ticket.hierarchyKind !== 'EPIC' && ticket.milestones.some((item) => item.id === milestone.id) && ticket.stateCategory !== 'CANCELED')
  const done = linked.filter((ticket) => ticket.stateCategory === 'DONE').length
  const percent = linked.length === 0 ? 0 : Math.round((done / linked.length) * 100)
  const today = localDay(new Date(now).toISOString())
  const remaining = milestone.targetOn ? daySpan(today, milestone.targetOn) : null
  const reachedDay = milestone.reachedAt ? localDay(milestone.reachedAt) : null
  const reachedDelta = milestone.state === 'REACHED' && reachedDay && milestone.targetOn ? daySpan(reachedDay, milestone.targetOn) : null
  const warning = milestone.state === 'OPEN' && remaining !== null && remaining < 0
  return (
    <article className={`planning-item state-${milestone.state.toLowerCase()}${warning ? ' is-warning' : ''}`}>
      <div className="planning-item-main">
        <strong>{milestone.name}</strong>
        <Badge tone={milestone.state === 'REACHED' ? 'accent' : 'neutral'}>{t(`planning.milestone.state.${milestone.state}`)}</Badge>
        {milestone.targetOn ? <small>{milestone.targetOn}</small> : null}
        {linked.length > 0 ? <small>{t('planning.milestone.progress', { done: String(done), total: String(linked.length), percent: String(percent) })}</small> : null}
        {milestone.state === 'OPEN' && remaining !== null ? (
          <small className={warning ? 'field-error' : 'hint'}>
            {remaining < 0 ? t('planning.milestone.overdue', { days: String(-remaining) }) : remaining === 0 ? t('planning.milestone.dueToday') : t('planning.milestone.remaining', { days: String(remaining) })}
          </small>
        ) : null}
        {milestone.state === 'REACHED' ? (
          <small>
            {reachedDelta === null ? t('planning.milestone.reachedUnknown') : reachedDelta > 0 ? t('planning.milestone.early', { days: String(reachedDelta) }) : reachedDelta < 0 ? t('planning.milestone.late', { days: String(-reachedDelta) }) : t('planning.milestone.onTime')}
          </small>
        ) : null}
        <button type="button" className="btn btn-ghost" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? t('planning.sprint.hideTickets') : t('planning.sprint.showTickets')}
        </button>
      </div>
      <ShortMarkdownEdit
        value={milestone.description}
        version={milestone.version}
        label={t('planning.milestone.description')}
        canEdit={manage}
        maxChars={SHORT_TEXT_MAX}
        empty={t('planning.milestone.descriptionEmpty')}
        editLabel={t('planning.milestone.descriptionEdit')}
        save={(description, expectedVersion) => writes.write(() => api.updateMilestone(milestone.id, { expectedVersion, description }))}
        reread={async () => { const latest = (await writes.planning()).milestones.find((item) => item.id === milestone.id)!; return { value: latest.description, version: latest.version } }}
        unsent={{ scope: planningScope(projectId, milestone.id), part: 'description' }}
        errorText={() => t('planning.milestone.descriptionFailed')}
      />
      {manage ? (
        <div className="planning-actions">
          {milestone.state === 'OPEN' ? (
            <>
              <Button type="button" variant="secondary" onClick={() => setState('REACHED')}>{t('planning.milestone.reach')}</Button>
              <Button type="button" variant="ghost" onClick={() => setState('CANCELED')}>{t('planning.milestone.cancel')}</Button>
            </>
          ) : (
            <Button type="button" variant="ghost" onClick={() => setState('OPEN')}>{t('planning.milestone.reopen')}</Button>
          )}
          <Button type="button" variant="ghost" disabled={milestone.state !== 'CANCELED'} onClick={onRemove}>{t('planning.delete.action')}</Button>
          {milestone.state !== 'CANCELED' ? <small className="field-hint">{t(milestone.state === 'REACHED' ? 'planning.delete.reopenMilestone' : 'planning.delete.cancelMilestone')}</small> : null}
        </div>
      ) : null}
      {expanded ? <MilestoneTickets milestone={milestone} projectId={projectId} workspaceId={workspaceId} /> : null}
    </article>
  )
}

function PlanningDeleteDialog({ kind, item, targets, run, onDone }: {
  kind: Mode
  item: Pick<Sprint | Milestone, 'id' | 'name'>
  targets: ReadonlyArray<Pick<Sprint | Milestone, 'id' | 'name' | 'state'>>
  run: Run
  onDone: () => void
}) {
  const { t } = useI18n()
  const [move, setMove] = useState(false)
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)
  const [reconfirm, setReconfirm] = useState(false)
  const query = useQuery({
    queryKey: queryKeys.planningDeletePreview(kind, item.id),
    queryFn: () => api.planningDeletePreview(kind, item.id),
    retry: false,
  })
  const sprint = kind === 'sprints'
  const foundTarget = targets.find((entry) => entry.id === target)

  async function confirm() {
    const preview = query.data
    if (!preview || busy || (move && !foundTarget)) return
    setBusy(true)
    let failure: unknown
    const ok = await run(async () => {
      try {
        await api.deletePlanningItem(kind, item.id, {
          expectedVersion: preview.version,
          expectedLinkedCount: preview.linkedCount,
          ...(move ? { reassignTo: foundTarget?.id } : {}),
        })
      } catch (error) {
        failure = error
        throw error
      }
    })
    if (ok) {
      notify({ message: t('planning.delete.done', { name: item.name }) })
      onDone()
      return
    }
    if (isApiError(failure) && (failure.status === 404 || failure.status === 409)) {
      const latest = await query.refetch()
      if (isApiError(latest.error) && (latest.error.status === 404 || latest.error.status === 409)) {
        notify({ message: t('planning.delete.changed') })
        onDone()
        return
      }
      setReconfirm(true)
    }
    setBusy(false)
  }

  return (
    <Dialog open title={t('planning.delete.title', { name: item.name })} onClose={() => { if (!busy) onDone() }}>
      <div className="view-form" aria-busy={busy || query.isFetching}>
        {query.isPending ? <p role="status">{t('loading')}</p> : null}
        {query.isError ? <p role="alert">{t('planning.error.generic')} <Button type="button" variant="secondary" onClick={() => void query.refetch()}>{t('query.retry')}</Button></p> : null}
        {query.data ? (
          <>
            <p>{t('planning.delete.count', { count: String(query.data.linkedCount) })}</p>
            {sprint && query.data.linkedCount > 0 ? <p className="field-hint">{t('planning.delete.breakdown', {
              done: String(query.data.done), canceled: String(query.data.canceled), unfinished: String(query.data.unfinished),
            })}</p> : null}
            {query.data.linkedCount > 0 && targets.length > 0 ? (
              <fieldset>
                <legend>{t('planning.delete.disposition')}</legend>
                <label><input type="radio" name="planning-delete-disposition" checked={!move} onChange={() => setMove(false)} /> {t(sprint ? 'planning.delete.backlog' : 'planning.delete.unlink')}</label>
                <label><input type="radio" name="planning-delete-disposition" checked={move} onChange={() => setMove(true)} /> {t('planning.delete.reassign')}</label>
                {move ? (
                  <label className="field"><span>{t('planning.delete.target')}</span>
                    <select value={target} onChange={(event) => setTarget(event.target.value)}>
                      <option value="">{t('planning.delete.target')}</option>
                      {targets.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                    </select>
                  </label>
                ) : null}
                {move && sprint && foundTarget?.state === 'ACTIVE' ? <p className="field-hint">{t('planning.delete.activeTarget')}</p> : null}
              </fieldset>
            ) : null}
            {sprint && query.data.linkedCount > 0 && targets.length === 0 ? <p className="field-hint">{t('planning.delete.backlogOnly')}</p> : null}
            <p>{t('planning.delete.irreversible')}</p>
          </>
        ) : null}
        {reconfirm ? <p role="status">{t('planning.delete.changed')}</p> : null}
        <div className="dialog-actions">
          <Button type="button" variant="secondary" data-autofocus disabled={busy} onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="button" variant="danger" disabled={!query.data || query.isFetching || query.isError || busy || (move && !foundTarget)} onClick={() => void confirm()}>{t('planning.delete.confirm')}</Button>
        </div>
      </div>
    </Dialog>
  )
}

function MilestoneTickets({ milestone, projectId, workspaceId }: { milestone: Milestone; projectId: string; workspaceId: string }) {
  const { t } = useI18n()
  const { board, tickets } = useProjectRows(projectId, workspaceId)
  const { selectedId, open } = useTicketPanel()
  const states = useRowStateChange(projectId)
  if (!board) return <p className="hint" role="status">{t('loading')}</p>
  const definition = { ...defaultDefinition(), group: 'STATUS' as const, filter: { ...emptyFilter(), milestoneIds: [milestone.id] } }
  const sections = buildSections(tickets, definition, { states: board.states, labels: labelSet(t) })
  return (
    <div className="sprint-tickets">
      {sections.length === 0 ? <p className="hint">{t('planning.milestone.noTickets')}</p> : null}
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
    </div>
  )
}
