import { useCallback, useEffect, useMemo, useState } from 'react'
import { useKeepRowFocus } from './useKeepRowFocus'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import type { BulkResult, ScopeLens, ScopeProject, ViewDefinition, ViewLayout, ViewSortField } from '@penfii/contracts'
import { api } from '../../api'
import { Button, EmptyState } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { BoardLayout } from './Board'
import { ArchivedTickets } from './ArchivedTickets'
import { BulkBar } from './BulkBar'
import { PhoneBulk } from './PhoneBulk'
import { ListLayout, type ListReorder } from './ListLayout'
import { moveErrorKey } from './moveErrors'
import { useTransitionFlow } from './transition'
import { useProjectLive } from './live'
import { useTicketPanel } from './panelParam'
import { refreshTicketCard } from './boardCards'
import { TableLayout } from './TableLayout'
import { MirrorRows } from './MirrorRows'
import { placementForStep } from './boardMoves'
import { useWorkView, type WorkTarget } from './useWorkView'
import { useWorkFullScreen } from './useWorkFullScreen'
import { ViewBar } from './ViewBar'
import { WorkflowButton, WorkflowUiProvider } from './workflowUi'
import { buildSections, siblingIds, tableColumns, workTicketsFromBoard, type Section, type WorkTicket } from './viewModel'
import { useIsMobile } from '../../design/useIsMobile'
import { useCompactWidth } from './useCompactWidth'
import { useScrollMemory } from './useScrollMemory'
import { refreshOwn } from '../../data/ownWrites'
import { useProjectBoard } from './useProjectBoard'
import { isArchived } from '../spaces/lifecycle'
import { lostRead } from '../../ui/QueryError'

/**
 * Work: one Ticket dataset shown as a Board, a List or a Table, from wherever the person is. A
 * Project offers all three; a Team or the Workspace offer List and Table, because a Board's
 * columns are one Project's States. The View decides which Tickets, how grouped and how shown;
 * the layout only draws them.
 */
/** "Select all" on a phone chooses, or releases, what the View shows; a chosen Ticket it does not show stays as it is (PFI-228). */
function toggleInView(current: Set<string>, inView: ReadonlySet<string>): Set<string> {
  const all = [...inView].every((id) => current.has(id))
  const next = new Set(current)
  for (const id of inView) {
    if (all) next.delete(id)
    else next.add(id)
  }
  return next
}

export function Work({ target, lens = 'ALL', title }: { target: WorkTarget; lens?: ScopeLens; title?: string }) {
  const { t } = useI18n()
  const [message, setMessage] = useState('')
  const onMissing = useCallback(() => setMessage(t('view.error.missing')), [t])
  const view = useWorkView(target, onMissing)
  const wide = target.kind !== 'PROJECT'
  return (
    <div className="board-view">
      {wide ? (
        <WideWork target={target} lens={lens} view={view} message={message} setMessage={setMessage} title={title} />
      ) : (
        <ProjectWork target={target} view={view} message={message} setMessage={setMessage} />
      )}
    </div>
  )
}

type ViewState = ReturnType<typeof useWorkView>

function sectionLabels(t: ReturnType<typeof useI18n>['t']) {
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

/**
 * The Table has two densities. The basic one is a grid of properties; the compact one is one row per Ticket (check,
 * key, a title that wraps and its State, with the other chosen properties after it). A phone and a narrow window
 * always draw the compact rows, whatever the person's density, because a grid would need a sideways scroll.
 */
function useTableMode(view: ViewState, wide: boolean) {
  const mobile = useIsMobile()
  const narrow = useCompactWidth()
  const layout: ViewLayout = view.layout === 'BOARD' ? 'BOARD' : 'TABLE'
  const compactRows = layout === 'TABLE' && (view.density === 'compact' || mobile || narrow)
  return { layout, mobile, compactRows, rowFields: new Set(tableColumns(view.definition, wide)) }
}

// ---- Project scope ------------------------------------------------------------------------

function ProjectWork({ target, view, message, setMessage }: { target: Extract<WorkTarget, { kind: 'PROJECT' }>; view: ViewState; message: string; setMessage: (message: string) => void }) {
  const { layout, mobile, compactRows, rowFields } = useTableMode(view, false)
  const scrollMemory = useScrollMemory('work')
  const { t } = useI18n()
  const full = useWorkFullScreen(layout === 'TABLE' && !mobile, view.loaded)
  const { projectId, workspaceId } = target
  const queryClient = useQueryClient()
  const board = useProjectBoard(projectId)
  const planning = useQuery(queries.projectPlanning(projectId))
  const labels = useQuery(queries.projectLabels(projectId))
  const members = useQuery(queries.projectMembers(projectId))
  const types = useQuery(queries.projectTypes(projectId))
  const space = useQuery(queries.space(workspaceId))
  useProjectLive(projectId)
  const { selectedId, open, openCreate } = useTicketPanel()
  const flow = useTransitionFlow()
  const stateNameOf = (stateId: string | undefined) => board.data?.states.find((state) => state.id === stateId)?.name ?? ''

  const projectName = space.data?.projects.find((project) => project.id === projectId)?.name ?? ''
  // The banner above already says an archived Project is read-only; the note about missing edit access would be wrong there.
  const archivedProject = isArchived(space.data?.projects.find((project) => project.id === projectId))
  const channels = useMemo(() => (space.data?.channels ?? []).filter((channel) => channel.projectId === projectId), [space.data, projectId])
  const data = board.data
  const tickets = useMemo(
    () => (data ? workTicketsFromBoard(data, projectName, new Map(channels.map((channel) => [channel.id, channel.name]))) : []),
    [data, projectName, channels],
  )
  const [selection, setSelection] = useState<Set<string>>(() => new Set())
  const [bulkResult, setBulkResult] = useState<BulkResult | null>(null)
  const [showArchive, setShowArchive] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [busy, setBusy] = useState<Set<string>>(() => new Set())
  // A choice belongs to the layout, filter, grouping, sorting and view it was made in.
  const choiceKey = selectionKey(view)
  useEffect(() => {
    setSelection(new Set())
    setBulkResult(null)
    setSelecting(false)
  }, [layout, projectId, choiceKey])

  if (board.isPending) return <div className="board-loading" aria-label={t('loading')}><span /><span /><span /></div>
  if (lostRead(board) || !data) {
    return (
      <EmptyState title={t('shell.project.work')} body={isApiError(board.error) && board.error.status === 403 ? t('projects.boardPermissionError') : t('work.board.loadError')}>
        <Button variant="secondary" onClick={() => void board.refetch()}>{t('query.retry')}</Button>
      </EmptyState>
    )
  }

  const definition = view.definition
  const plan = planning.data
  const missingSprint = plan && definition.filter.sprintIds.length > 0
    && !definition.filter.sprintIds.some((id) => plan.sprints.some((sprint) => sprint.id === id))
  const missingMilestone = plan && definition.filter.milestoneIds.length > 0
    && !definition.filter.milestoneIds.some((id) => plan.milestones.some((milestone) => milestone.id === id))
  if (missingSprint || missingMilestone) {
    return (
      <EmptyState title={t('shell.project.planning')} body={t(missingSprint ? 'planning.delete.sprintUnavailable' : 'planning.delete.milestoneUnavailable')}>
        <Link className="btn btn-secondary" to={`/w/${workspaceId}/projects/${projectId}/planning`}>{t('planning.delete.backToPlan')}</Link>
      </EmptyState>
    )
  }
  const labelSet = sectionLabels(t)
  // The Label group a Table groups by (or a Board's columns are), with the labels in it.
  const labelGroup = definition.group === 'LABEL_GROUP' ? view.labelGroups.find((group) => group.id === definition.labelGroupId) : undefined
  const labelGroupContext = labelGroup ? { group: labelGroup, labels: (labels.data ?? []).filter((label) => label.groupId === labelGroup.id) } : undefined
  const sections = layout === 'BOARD' ? [] : buildSections(tickets, definition, { states: data.states, sprints: planning.data?.sprints, members: members.data ?? [], labels: labelSet, labelGroup: labelGroupContext })
  // The count of Tickets the View shows, whatever the layout draws.
  const shown = new Set(buildSections(tickets, { ...definition, group: 'NONE' }, { labels: labelSet }).flatMap((section) => section.tickets.map((ticket) => ticket.id))).size
  const total = tickets.length

  async function changeState(ticket: WorkTicket, stateId: string) {
    if (busy.has(ticket.id)) return
    setMessage('')
    setBusy((items) => new Set(items).add(ticket.id))
    try {
      const outcome = await flow.run({ id: ticket.id, key: ticket.key, title: ticket.title, projectId: ticket.projectId }, stateNameOf(stateId), (extra) =>
        api.changeTicketStatus(ticket.id, { expectedRevision: ticket.revisionNo, statusId: stateId, ...extra }, newIdempotencyKey()),
      )
      if (!outcome.ok && !outcome.cancelled) setMessage(t(moveErrorKey(outcome.cause)))
    } finally {
      setBusy((items) => {
        const next = new Set(items)
        next.delete(ticket.id)
        return next
      })
      await refreshTicketCard(queryClient, ticket.id, projectId)
    }
  }

  async function place(ticket: WorkTicket, placement: Parameters<typeof api.moveTicket>[1]) {
    if (busy.has(ticket.id)) return
    setMessage('')
    setBusy((items) => new Set(items).add(ticket.id))
    try {
      const outcome = await flow.run({ id: ticket.id, key: ticket.key, title: ticket.title, projectId: ticket.projectId }, stateNameOf(placement.statusId), (extra) =>
        api.moveTicket(ticket.id, { ...placement, ...extra }, newIdempotencyKey()),
      )
      if (!outcome.ok && !outcome.cancelled) setMessage(t(moveErrorKey(outcome.cause)))
    } finally {
      setBusy((items) => {
        const next = new Set(items)
        next.delete(ticket.id)
        return next
      })
      await refreshTicketCard(queryClient, ticket.id, projectId)
    }
  }

  // The shared order is the Project's; any section of a List may move a row within itself.
  const ordered = definition.sort.field === 'RANK' && definition.sort.dir === 'ASC'
  const reorder: ListReorder | undefined =
    data.canEdit && ordered
      ? {
          canStep: (ticket, section) => siblingIds(section, ticket).length > 1,
          step: (ticket, section, step) => {
            const placement = placementForStep(siblingIds(section, ticket), ticket.id, step)
            if (placement) void place(ticket, placement)
          },
          top: (ticket, section) => {
            const first = siblingIds(section, ticket)[0]
            if (first && first !== ticket.id) void place(ticket, { beforeId: first })
            else if (!first) void place(ticket, { position: 'first' })
          },
        }
      : undefined

  const chosen = tickets.filter((ticket) => selection.has(ticket.id))
  const inView = new Set(sections.flatMap((section) => section.tickets.map((ticket) => ticket.id)))
  const hidden = chosen.filter((ticket) => !inView.has(ticket.id)).length

  function setSort(field: ViewSortField) {
    const same = definition.sort.field === field
    view.setDefinition({ ...definition, sort: { field, dir: same && definition.sort.dir === 'ASC' ? 'DESC' : 'ASC' } })
  }

  function refresh() {
    void refreshOwn(queryClient, [queryKeys.projectBoard(projectId), queryKeys.projectPlanning(projectId), queryKeys.projectArchive(projectId), queryKeys.all.ticket])
  }

  function afterBulk(result: BulkResult | null) {
    setBulkResult(result)
    if (!result) return
    const failed = new Set(result.items.filter((item) => !item.ok).map((item) => item.ticketId))
    setSelection(failed)
    refresh()
  }

  /** After an Archive was taken back: its "archived" result no longer holds. */
  function afterUndo() {
    setBulkResult(null)
    refresh()
  }

  return (
    <WorkflowUiProvider projectId={projectId} canManage={data.canManageWorkflow}>
      {flow.dialog}
      <ViewBar
        workspaceId={workspaceId}
        target="PROJECT"
        layout={layout}
        density={view.density}
        ownDisplay={view.hasOwnDisplay}
        onResetDisplay={view.resetDisplay}
        isAdmin={data.canManageWorkflow}
        views={view.views}
        activeId={view.active?.id ?? null}
        definition={definition}
        dirty={view.dirty}
        labels={labels.data ?? []}
        labelGroups={view.labelGroups}
        groupGone={view.labelGroupGone}
        onDismissGroupGone={view.dismissLabelGroupGone}
        members={members.data ?? []}
        types={types.data ?? []}
        planning={planning.data}
        channels={channels}
        onLayout={view.setLayout}
        onSelect={(id) => {
          setMessage('')
          view.select(id)
        }}
        onChange={view.setDefinition}
        onReset={view.reset}
        onSave={view.saveChanges}
        onSaveAs={view.saveAs}
        onRename={view.rename}
        onDelete={view.remove}
        actions={<WorkflowButton projectId={projectId} board={data} />}
      />
      <div className="board-toolbar">
        {!data.canEdit && !archivedProject ? <p className="board-note" role="note">{t('work.board.readOnly')}</p> : <span />}
        {shown !== total ? <small className="field-hint">{t(layout === 'BOARD' && data.columns.some((column) => (column.mirrors?.length ?? 0) > 0) ? 'view.filter.result.mirrors' : 'view.filter.result', { shown: shown, total: total })}</small> : null}
        {layout === 'TABLE' && labelGroup?.selection === 'MULTIPLE' ? <small className="field-hint">{t('labelGroups.view.overlap')}</small> : null}
        {data.canEdit && layout !== 'BOARD' ? <Button type="button" variant="secondary" onClick={() => openCreate({ projectId })}>{t('work.addTicket')}</Button> : null}
        <Button type="button" variant="ghost" aria-pressed={showArchive} onClick={() => setShowArchive((on) => !on)}>{t('archive.open')}</Button>
        {layout === 'TABLE' && !mobile ? (
          <button ref={full.toggle} type="button" className="btn btn-ghost" aria-pressed={full.on} aria-keyshortcuts={full.on ? 'Escape' : undefined} onClick={() => full.set(!full.on)}>
            {t('work.fullScreen')}
          </button>
        ) : null}
        {mobile && layout === 'TABLE' && data.canEdit && total > 0 ? <Button type="button" variant="secondary" aria-pressed={selecting} onClick={() => { setSelecting((on) => !on); setSelection(new Set()); setBulkResult(null) }}>{t('bulk.select')}</Button> : null}
      </div>
      {showArchive ? <ArchivedTickets projectId={projectId} onOpen={(id) => open(id)} onClose={() => setShowArchive(false)} /> : null}
      {layout === 'BOARD' ? (
        <BoardLayout projectId={projectId} data={data} definition={definition} labelGroup={labelGroupContext} planning={planning.data} members={members.data ?? []} message={message} onMessage={setMessage} />
      ) : (
        <>
          {message ? <p className="board-error" role="alert">{message}</p> : null}
          {layout === 'TABLE' && !mobile && (chosen.length > 0 || bulkResult) ? <BulkBar hidden={hidden} workspaceId={workspaceId} selected={chosen} result={bulkResult} names={new Map(tickets.map((ticket) => [ticket.id, { key: ticket.key, title: ticket.title }]))} onClear={() => { setSelection(new Set()); setBulkResult(null) }} onResult={afterBulk} canArchive={() => data.canManageWorkflow} scope={t('bulk.lifecycle.scopeTable')} onRefresh={afterUndo} /> : null}
          {total === 0 && !data.columns.some((column) => (column.mirrors?.length ?? 0) > 0) ? <p className="board-empty">{t('work.board.empty')}</p> : null}
          {total > 0 && sections.length === 0 ? <p className="board-empty">{t('work.list.noMatch')}</p> : null}
          <div className="work-scroll" ref={scrollMemory}>
            {compactRows ? (
              <ListLayout
                capKey={choiceKey}
                sections={sections}
                selectedId={selectedId}
                wide={false}
                states={data.states}
                busy={busy}
                canEdit={() => data.canEdit}
                reorder={reorder}
                onOpen={(id) => {
                  setMessage('')
                  open(id)
                }}
                onState={(ticket, stateId) => void changeState(ticket, stateId)}
                fields={rowFields}
                wrapTitles
                select={selectMode(selecting, mobile, selection, setSelection)}
              />
            ) : (
              <TableLayout
                capKey={choiceKey}
                sections={sections}
                columns={tableColumns(definition, false)}
                sort={definition.sort}
                selectedId={selectedId}
                selection={selection}
                states={data.states}
                busy={busy}
                canEdit={() => data.canEdit}
                onSort={setSort}
                onSelect={(ids, on) => setSelection((current) => toggleAll(current, ids, on))}
                onOpen={(id) => {
                  setMessage('')
                  open(id)
                }}
                onState={(ticket, stateId) => void changeState(ticket, stateId)}
              />
            )}
            <MirrorRows
              board={data}
              onOpen={(id) => {
                setMessage('')
                open(id)
              }}
            />
          </div>
          {selecting && mobile && layout === 'TABLE' ? <PhoneBulk hidden={hidden} workspaceId={workspaceId} selected={chosen} result={bulkResult} names={new Map(tickets.map((ticket) => [ticket.id, { key: ticket.key, title: ticket.title }]))} onAll={() => setSelection((current) => toggleInView(current, inView))} onDone={() => { setSelecting(false); setSelection(new Set()); setBulkResult(null) }} onResult={afterBulk} canArchive={() => data.canManageWorkflow} onRefresh={afterUndo} /> : null}
        </>
      )}
    </WorkflowUiProvider>
  )
}

/** What a choice of Tickets belongs to besides the layout: the filter, grouping, sorting and the view itself. */
function selectionKey(view: ViewState): string {
  return JSON.stringify([view.active?.id ?? null, view.definition.filter, view.definition.group, view.definition.sort])
}

/** The choice a compact row offers: a check beside the row, or (on a phone, once "Select" is on) tapping the row. */
function selectMode(selecting: boolean, mobile: boolean, chosen: Set<string>, set: (update: (current: Set<string>) => Set<string>) => void) {
  if (mobile && !selecting) return undefined
  return {
    chosen,
    inline: !mobile,
    onToggle: (id: string) => set((current) => toggleAll(current, [id], !current.has(id))),
    onToggleMany: (ids: string[], on: boolean) => set((current) => toggleAll(current, ids, on)),
  }
}

function toggleAll(current: Set<string>, ids: string[], on: boolean): Set<string> {
  const next = new Set(current)
  for (const id of ids) {
    if (on) next.add(id)
    else next.delete(id)
  }
  return next
}

// ---- Team and Workspace scope ---------------------------------------------------------------

function WideWork({
  target,
  lens,
  view,
  message,
  setMessage,
  title,
}: {
  target: Exclude<WorkTarget, { kind: 'PROJECT' }>
  lens: ScopeLens
  view: ViewState
  message: string
  setMessage: (message: string) => void
  title?: string
}) {
  const { layout, mobile, compactRows, rowFields } = useTableMode(view, true)
  const scrollMemory = useScrollMemory('work-wide')
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { selectedId, open } = useTicketPanel()
  const flow = useTransitionFlow()
  const stateNameOf = (_stateId: string | undefined) => ''
  const scope = target.kind === 'TEAM' ? ({ kind: 'TEAM', teamId: target.teamId } as const) : ({ kind: 'WORKSPACE' } as const)
  // Choosing Projects in the filter also narrows the request, because a scope over the cap is cut on the server.
  const narrowed = [...view.definition.filter.projectIds].sort()
  const dataset = useQuery({ ...queries.scopeDataset(target.workspaceId, scope, lens, narrowed), refetchOnWindowFocus: true, placeholderData: (previous) => previous })
  const [selection, setSelection] = useState<Set<string>>(() => new Set())
  const [bulkResult, setBulkResult] = useState<BulkResult | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [busy, setBusy] = useState<Set<string>>(() => new Set())
  const choiceKey = selectionKey(view)
  useEffect(() => {
    setSelection(new Set())
    setBulkResult(null)
    setSelecting(false)
  }, [layout, lens, choiceKey])
  const space = useQuery(queries.space(target.workspaceId))
  const manageable = useMemo(() => new Map((space.data?.projects ?? []).map((project) => [project.id, project.canManage])), [space.data])

  const tickets: WorkTicket[] = useMemo(() => dataset.data?.tickets ?? [], [dataset.data])
  // A Ticket that left the list (given to someone else, say) leaves the choice too, and passes its focus on (PFI-276).
  useEffect(() => {
    setSelection((current) => {
      const kept = [...current].filter((id) => tickets.some((ticket) => ticket.id === id))
      return kept.length === current.size ? current : new Set(kept)
    })
  }, [tickets])
  useKeepRowFocus()
  const projects: ScopeProject[] = dataset.data?.projects ?? []
  const people = useMemo(() => {
    const seen = new Map<string, string>()
    for (const ticket of tickets) if (ticket.assigneeId && ticket.assigneeName) seen.set(ticket.assigneeId, ticket.assigneeName)
    return [...seen.entries()].map(([userId, displayName]) => ({ userId, displayName }))
  }, [tickets])

  if (dataset.isPending) return <div className="board-loading" aria-label={t('loading')}><span /><span /><span /></div>
  if (lostRead(dataset) || !dataset.data) {
    return (
      <EmptyState title={title ?? t('work.wide.title')} body={t('work.wide.loadError')}>
        <Button variant="secondary" onClick={() => void dataset.refetch()}>{t('query.retry')}</Button>
      </EmptyState>
    )
  }

  const definition = view.definition
  const sections = buildSections(tickets, definition, { members: people, labels: sectionLabels(t) })
  const shown = new Set(sections.flatMap((section) => section.tickets.map((ticket) => ticket.id))).size
  const editable = new Map(projects.map((project) => [project.id, project.canEdit]))

  async function changeState(ticket: WorkTicket, stateId: string) {
    if (busy.has(ticket.id)) return
    setMessage('')
    setBusy((items) => new Set(items).add(ticket.id))
    try {
      const outcome = await flow.run({ id: ticket.id, key: ticket.key, title: ticket.title, projectId: ticket.projectId }, stateNameOf(stateId), (extra) =>
        api.changeTicketStatus(ticket.id, { expectedRevision: ticket.revisionNo, statusId: stateId, ...extra }, newIdempotencyKey()),
      )
      if (!outcome.ok && !outcome.cancelled) setMessage(t(moveErrorKey(outcome.cause)))
    } finally {
      setBusy((items) => {
        const next = new Set(items)
        next.delete(ticket.id)
        return next
      })
      await refreshTicketCard(queryClient, ticket.id, ticket.projectId)
    }
  }

  function setSort(field: ViewSortField) {
    const same = definition.sort.field === field
    view.setDefinition({ ...definition, sort: { field, dir: same && definition.sort.dir === 'ASC' ? 'DESC' : 'ASC' } })
  }

  const chosen = tickets.filter((ticket) => selection.has(ticket.id))
  const inView = new Set(sections.flatMap((section) => section.tickets.map((ticket) => ticket.id)))
  const hidden = chosen.filter((ticket) => !inView.has(ticket.id)).length
  function refreshWide() {
    void refreshOwn(queryClient, [queryKeys.all.scopeDataset, queryKeys.all.ticket])
  }
  function afterWideBulk(result: BulkResult | null) {
    setBulkResult(result)
    if (!result) return
    setSelection(new Set(result.items.filter((item) => !item.ok).map((item) => item.ticketId)))
    refreshWide()
  }
  function afterWideUndo() {
    setBulkResult(null)
    refreshWide()
  }
  const definitionForBar: ViewDefinition = definition

  return (
    <>
      {flow.dialog}
      <ViewBar
        workspaceId={target.workspaceId}
        target={target.kind}
        layout={layout}
        density={view.density}
        ownDisplay={view.hasOwnDisplay}
        onResetDisplay={view.resetDisplay}
        isAdmin={false}
        views={view.views}
        activeId={view.active?.id ?? null}
        definition={definitionForBar}
        dirty={view.dirty}
        labels={[]}
        members={people}
        types={[]}
        planning={undefined}
        projects={projects}
        onLayout={view.setLayout}
        onSelect={(id) => {
          setMessage('')
          view.select(id)
        }}
        onChange={view.setDefinition}
        onReset={view.reset}
        onSave={view.saveChanges}
        onSaveAs={view.saveAs}
        onRename={view.rename}
        onDelete={view.remove}
      />
      <div className="board-toolbar">
        <small className="field-hint">{t('work.wide.hint')}</small>
        {shown !== tickets.length ? <small className="field-hint">{t('view.filter.result', { shown: shown, total: tickets.length })}</small> : null}
        {mobile && layout === 'TABLE' && tickets.length > 0 ? <Button type="button" variant="secondary" aria-pressed={selecting} onClick={() => { setSelecting((on) => !on); setSelection(new Set()); setBulkResult(null) }}>{t('bulk.select')}</Button> : null}
      </div>
      {dataset.data.truncated ? <p className="board-note" role="note">{t('work.wide.truncated')}</p> : null}
      {message ? <p className="board-error" role="alert">{message}</p> : null}
      {layout === 'TABLE' && !mobile && (chosen.length > 0 || bulkResult) ? (
        <BulkBar
          hidden={hidden}
          workspaceId={target.workspaceId}
          selected={chosen}
          result={bulkResult}
          names={new Map(tickets.map((ticket) => [ticket.id, { key: ticket.key, title: ticket.title }]))}
          onClear={() => {
            setSelection(new Set())
            setBulkResult(null)
          }}
          onResult={afterWideBulk}
          canArchive={(projectId) => manageable.get(projectId) ?? false}
          scope={dataset.data.truncated ? t('bulk.lifecycle.scopeTruncated') : t('bulk.lifecycle.scopeTable')}
          onRefresh={afterWideUndo}
        />
      ) : null}
      {tickets.length === 0 ? <p className="board-empty">{t('work.wide.empty')}</p> : null}
      {tickets.length > 0 && sections.length === 0 ? <p className="board-empty">{t('work.list.noMatch')}</p> : null}
      <div className="work-scroll" ref={scrollMemory}>
        {compactRows ? (
          <ListLayout
            capKey={choiceKey}
            sections={sections as Section[]}
            selectedId={selectedId}
            wide
            busy={busy}
            canEdit={(ticket) => editable.get(ticket.projectId) ?? false}
            onOpen={(id) => {
              setMessage('')
              open(id)
            }}
            onState={(ticket, stateId) => void changeState(ticket, stateId)}
            fields={rowFields}
            wrapTitles
            select={selectMode(selecting, mobile, selection, setSelection)}
          />
        ) : (
          <TableLayout
            capKey={choiceKey}
            sections={sections}
            columns={tableColumns(definition, true)}
            sort={definition.sort}
            selectedId={selectedId}
            selection={selection}
            busy={busy}
            canEdit={(ticket) => editable.get(ticket.projectId) ?? false}
            onSort={setSort}
            onSelect={(ids, on) => setSelection((current) => toggleAll(current, ids, on))}
            onOpen={(id) => {
              setMessage('')
              open(id)
            }}
            onState={(ticket, stateId) => void changeState(ticket, stateId)}
          />
        )}
      </div>
      {selecting && mobile && layout === 'TABLE' ? (
        <PhoneBulk
          hidden={hidden}
          workspaceId={target.workspaceId}
          selected={chosen}
          result={bulkResult}
          names={new Map(tickets.map((ticket) => [ticket.id, { key: ticket.key, title: ticket.title }]))}
          onAll={() => setSelection((current) => {
            const all = sections.flatMap((section) => section.tickets).filter((ticket) => editable.get(ticket.projectId)).map((ticket) => ticket.id)
            return toggleInView(current, new Set(all))
          })}
          onDone={() => { setSelecting(false); setSelection(new Set()); setBulkResult(null) }}
          onResult={afterWideBulk}
          canArchive={(projectId) => manageable.get(projectId) ?? false}
          onRefresh={afterWideUndo}
        />
      ) : null}
    </>
  )
}
