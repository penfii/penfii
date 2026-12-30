import { useRef, useEffect, useMemo, useState } from 'react'
import { FavoriteButton } from '../modules/personal/SavedButtons'
import { Link, useLocation, useParams, useSearchParams } from 'react-router'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Department, Team, WorkspacePerson } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { api } from '../api'
import { Badge, Button, Select, Tabs, useConfirm } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'
import { useSession } from '../modules/identity'
import { PersonButton } from '../modules/people/PersonButton'
import { useAdminAction } from '../modules/admin/useAdminAction'
import { AddImpact } from '../modules/spaces/AddImpact'
import { BatchAssignDialog } from '../modules/spaces/BatchAssignDialog'
import { OrgStructureEditor } from '../modules/spaces/OrgStructureEditor'
import { ShortLeaveGuard } from '../ui/ShortLeaveGuard'
import { branchCounts, departmentPath, distinctPeople, matchOrg, subtreeIds, type OrgMove } from '../modules/spaces/orgTree'
import { TeamArchiveSection, RestoreTeamButton } from '../modules/spaces/TeamArchiveSection'
import { TeamChannelsTab } from '../modules/spaces/TeamChannelsTab'
import { TeamInfoForm } from '../modules/spaces/TeamInfoForm'
import { TeamMembersPanel } from '../modules/spaces/TeamMembersPanel'
import { TeamPreview } from '../modules/spaces/TeamPreview'
import { TeamProjectsTab } from '../modules/spaces/TeamProjectsTab'
import { activeTeams, isArchivedTeam } from '../modules/spaces/teamState'
import '../modules/spaces/teamLifecycle.css'
import '../modules/spaces/orgChart.css'
import { formatStamp } from '../format'
import { isWorkspaceManager } from '../modules/spaces/capabilities'
import { useWorkspaceRole } from '../modules/spaces/useWorkspaceRole'
import { Work } from '../modules/work/Work'
import { queryKeys } from '../data/queryKeys'
import { queries } from '../data/queries'
import { OpenCreate } from '../shell/WorkspaceShell'
import { ShortMarkdownSummary, ShortMarkdownView } from '../modules/markdown-editor/ShortField'
import { AllTeams } from './AllTeams'
import { useMemberSearchMemory } from './memberSearchMemory'
import { QueryError, failedOf } from '../ui/QueryError'

export function TeamsPage() {
  const { teamId } = useParams()
  const { pathname } = useLocation()
  if (pathname.endsWith('/members')) return <MembersDirectory />
  if (teamId) return <TeamDetail teamId={teamId} />
  if (pathname.endsWith('/directory/teams')) return <AllTeams />
  return <OrgList />
}

function usePeople(workspaceId: string) {
  return useQuery({ ...queries.people(workspaceId), enabled: workspaceId.length > 0 })
}

function OrgList() {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const session = useSession()
  const role = useWorkspaceRole(workspaceId)
  const space = useQuery(queries.space(workspaceId))
  const departments = useQuery(queries.departments(workspaceId))
  const people = usePeople(workspaceId)
  const { confirm, dialog } = useConfirm()
  const [editing, setEditing] = useState(false)
  const [moves, setMoves] = useState<OrgMove[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [params, setParams] = useSearchParams()
  const [query, setQueryState] = useState('')
  const [scope, setScopeState] = useState<'all' | 'mine'>('all')
  // "View in org chart" arrives with `?focus=team:<id>`: the Team is found, highlighted and its preview opened.
  const focusParam = params.get('focus')
  const focusId = focusParam?.startsWith('team:') ? focusParam.slice('team:'.length) : null
  const [selectedId, setSelectedId] = useState<string | null>(focusId)
  const endFocus = () =>
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.delete('focus')
      return next
    }, { replace: true })
  // Choosing a search or a scope of your own ends the location: you are looking for something else now.
  const setQuery = (value: string) => {
    setQueryState(value)
    if (focusId) endFocus()
  }
  const setScope = (value: 'all' | 'mine') => {
    setScopeState(value)
    if (focusId) endFocus()
  }
  useEffect(() => {
    if (focusId) setSelectedId(focusId)
  }, [focusId])
  const everyone = people.data ?? []
  const mine = new Set(everyone.find((person) => person.userId === session.data?.id)?.teams.map((team) => team.id) ?? [])
  const allTeams = space.data?.teams ?? []
  const hasArchived = allTeams.some(isArchivedTeam)
  const liveTeams = activeTeams(allTeams)
  const focusTeam = focusId ? allTeams.find((team) => team.id === focusId) : undefined
  // The Team that is looked for must be visible. If the person's own search, scope or archive setting would hide it, those
  // are set aside for this screen only; they are not changed, and they apply again once the location ends.
  const relaxed = !editing && focusTeam !== undefined && (query.trim() !== '' || scope === 'mine' || (isArchivedTeam(focusTeam) && !showArchived))
  const effectiveQuery = relaxed ? '' : query
  const effectiveScope = relaxed ? 'all' : scope
  const teams = showArchived || (relaxed && focusTeam !== undefined && isArchivedTeam(focusTeam)) ? allTeams : liveTeams
  const tree = departments.data ?? []
  const roots = tree.filter((department) => department.parentId === null)
  const filtering = effectiveQuery.trim() !== '' || effectiveScope === 'mine'
  const match = matchOrg(effectiveQuery, tree, teams, everyone)
  const shownTeams = teams.filter((team) => match.teamIds.has(team.id) && (effectiveScope === 'all' || mine.has(team.id)))
  // With a filter on, only departments that lead to a shown Team stay.
  const departmentShown = (department: Department) => !filtering || shownTeams.some((team) => subtreeIds(tree, department.id).has(team.departmentId ?? ''))
  const unplaced = shownTeams.filter((team) => !team.departmentId || !tree.some((department) => department.id === team.departmentId))
  const needle = effectiveQuery.trim().toLowerCase()
  const unaffiliated = everyone.filter((person) => person.state === 'ACTIVE' && person.teams.length === 0)
  const shownUnaffiliated = unaffiliated.filter((person) => needle === '' || person.displayName.toLowerCase().includes(needle) || person.email.toLowerCase().includes(needle))
  const selected = shownTeams.find((team) => team.id === selectedId) ?? null
  const nothing = filtering && shownTeams.length === 0 && (effectiveScope === 'mine' || shownUnaffiliated.length === 0)
  // Once the Team is on screen, bring it into view and put the keyboard on it.
  const found = focusTeam !== undefined && shownTeams.some((team) => team.id === focusTeam.id) && !editing
  useEffect(() => {
    if (!found || !focusId) return
    const target = document.querySelector<HTMLElement>(`[data-team-id="${focusId}"]`)
    target?.scrollIntoView?.({ block: 'center' })
    target?.querySelector<HTMLElement>('.team-card-name')?.focus({ preventScroll: true })
  }, [found, focusId])
  const focusMissing = focusId !== null && space.isSuccess && !focusTeam
  async function toggleEditing() {
    if (editing && moves.length > 0) {
      if (!(await confirm({ title: t('orgEdit.leaveTitle'), body: t('orgEdit.leaveBody', { count: moves.length }), confirmLabel: t('orgEdit.leave') }))) return
      setMoves([])
    }
    setEditing((value) => !value)
  }
  return (
    <div className="page-scroll teams-page">
      <header className="page-intro">
        <h1>{t('teams.org')}</h1>
        <p className="hint">{t('teams.lead')}</p>
        {/* A count of people not read yet, or not to be read, would be a claim (UI-2 R-7). */}
        {people.data ? <p className="hint org-summary">
          {t('org.summary', { departments: tree.length, teams: liveTeams.length, people: everyone.filter((person) => person.state === 'ACTIVE').length })}
        </p> : null}
        {isWorkspaceManager(role) ? (
          <Button type="button" variant="secondary" onClick={() => void toggleEditing()}>
            {editing ? t('teams.editDone') : t('teams.edit')}
          </Button>
        ) : null}
      </header>
      {editing ? null : (
        <div className="org-toolbar">
          <label className="field org-search">
            <span>{t('org.search')}</span>
            <input value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <div className="row-actions" role="group" aria-label={t('org.scope')}>
            <Button type="button" variant={scope === 'all' ? 'primary' : 'secondary'} aria-pressed={scope === 'all'} onClick={() => setScope('all')}>{t('org.scope.all')}</Button>
            <Button type="button" variant={scope === 'mine' ? 'primary' : 'secondary'} aria-pressed={scope === 'mine'} onClick={() => setScope('mine')}>{t('org.scope.mine')}</Button>
          </div>
          {hasArchived ? (
            <label className="switch-line">
              <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
              <span>{t('teams.showArchived')}</span>
            </label>
          ) : null}
        </div>
      )}
      {space.isPending || departments.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {failedOf(space, departments, people) ? <QueryError query={failedOf(space, departments, people)!} message={t('error.generic')} compact /> : null}
      {!editing && focusId && (focusTeam || focusMissing) ? (
        <div className="org-focus-banner" role="status">
          <p>
            <strong>{focusTeam ? t('org.focus.title', { name: focusTeam.name }) : t('org.focus.missing')}</strong>
            {focusTeam && relaxed ? <> {t('org.focus.relaxed')}</> : null}
          </p>
          <Button type="button" variant="secondary" onClick={endFocus}>{t('org.focus.end')}</Button>
        </div>
      ) : null}
      {/* Staged moves are only on this screen: leaving or reloading asks first. */}
      <ShortLeaveGuard active={moves.length > 0} onDiscard={() => setMoves([])} />
      {editing ? (
        <OrgStructureEditor workspaceId={workspaceId} departments={tree} teams={liveTeams} moves={moves} onMoves={setMoves} />
      ) : (
        <>
          {allTeams.length === 0 && tree.length === 0 && space.isSuccess ? <p className="hint">{t('teams.none')}</p> : null}
          {nothing ? <p className="hint" role="status">{effectiveScope === 'mine' && needle === '' ? t('org.noMine') : t('org.noMatch')}</p> : null}
          <div className={selected ? 'org-layout has-preview' : 'org-layout'}>
            <div className="org-tree">
              {roots.filter(departmentShown).map((department) => (
                <DepartmentBranch
                  key={department.id}
                  workspaceId={workspaceId}
                  department={department}
                  departments={tree}
                  teams={shownTeams}
                  counted={teams}
                  people={everyone}
                  mine={mine}
                  selectedId={selectedId}
                  focusId={found ? focusId : null}
                  onSelect={setSelectedId}
                  visible={departmentShown}
                />
              ))}
              {unplaced.length > 0 ? (
                <section className="card settings-card">
                  <h2>{t('teams.unplaced')}</h2>
                  <TeamCards workspaceId={workspaceId} teams={unplaced} people={everyone} mine={mine} selectedId={selectedId} focusId={found ? focusId : null} onSelect={setSelectedId} />
                </section>
              ) : null}
              {effectiveScope === 'all' && people.data && (needle === '' || shownUnaffiliated.length > 0) ? (
                <section className="card settings-card">
                  <h2>{t('org.unaffiliatedTitle', { count: shownUnaffiliated.length })}</h2>
                  <p className="hint">{t('org.unaffiliatedLead')}</p>
                  {shownUnaffiliated.length > 0 ? <PeopleList people={shownUnaffiliated} workspaceId={workspaceId} /> : null}
                </section>
              ) : null}
            </div>
            {selected ? <TeamPreview key={selected.id} workspaceId={workspaceId} team={selected} departments={tree} onClose={() => setSelectedId(null)} /> : null}
          </div>
        </>
      )}
      {dialog}
    </div>
  )
}

function DepartmentBranch({
  workspaceId,
  department,
  departments,
  teams,
  counted,
  people,
  mine,
  selectedId,
  focusId,
  onSelect,
  visible,
}: {
  workspaceId: string
  department: Department
  departments: Department[]
  /** The Teams that are shown. */
  teams: Team[]
  /** The Teams the counts are taken over, whatever the filter. */
  counted: Team[]
  people: WorkspacePerson[]
  mine: Set<string>
  selectedId: string | null
  focusId: string | null
  onSelect: (id: string | null) => void
  visible: (department: Department) => boolean
}) {
  const known = usePeople(workspaceId).data !== undefined
  const { t } = useI18n()
  const children = departments.filter((item) => item.parentId === department.id && visible(item))
  const here = teams.filter((team) => team.departmentId === department.id)
  const counts = branchCounts(departments, counted, people, department.id)
  return (
    <section className="department-branch">
      <h2>{department.name}</h2>
      {known ? <p className="hint">{t('org.branch', { teams: counts.teams, people: counts.people })}</p> : null}
      <TeamCards workspaceId={workspaceId} teams={here} people={people} mine={mine} selectedId={selectedId} focusId={focusId} onSelect={onSelect} />
      {children.map((child) => (
        <DepartmentBranch key={child.id} workspaceId={workspaceId} department={child} departments={departments} teams={teams} counted={counted} people={people} mine={mine} selectedId={selectedId} focusId={focusId} onSelect={onSelect} visible={visible} />
      ))}
    </section>
  )
}

function TeamCards({
  workspaceId,
  teams,
  people,
  mine,
  selectedId,
  focusId = null,
  onSelect,
}: {
  workspaceId: string
  teams: Team[]
  people: WorkspacePerson[]
  mine: Set<string>
  selectedId: string | null
  /** The Team that was asked for ("View in org chart"): marked in words as well as by its outline. */
  focusId?: string | null
  onSelect: (id: string | null) => void
}) {
  const known = usePeople(workspaceId).data !== undefined
  const { t } = useI18n()
  if (teams.length === 0) return null
  return (
    <ul className="team-cards">
      {teams.map((team) => {
        const count = distinctPeople(people, new Set([team.id]))
        const archived = isArchivedTeam(team)
        return (
          <li key={team.id} data-team-id={team.id} className={['card team-card', mine.has(team.id) ? 'is-mine' : '', archived ? 'is-archived' : '', selectedId === team.id ? 'is-selected' : '', focusId === team.id ? 'is-focus' : ''].filter(Boolean).join(' ')}>
            <button type="button" className="team-card-name" aria-pressed={selectedId === team.id} aria-label={t('org.preview', { name: team.name })} onClick={() => onSelect(selectedId === team.id ? null : team.id)}>
              <strong>{team.name}</strong>
            </button>
            <FavoriteButton workspaceId={workspaceId} kind="TEAM" targetId={team.id} label={team.name} className="icon-button team-card-favorite" />
            {focusId === team.id ? <Badge tone="accent">{t('org.focus.tag')}</Badge> : null}
            {archived ? <Badge>{t('teams.archivedTag')}</Badge> : null}
            {mine.has(team.id) ? <span className="hint">{t('teams.mine')}</span> : null}
            {team.description ? <p className="hint team-card-description"><ShortMarkdownSummary source={team.description} /></p> : null}
            {archived || !known ? null : <p className="hint">{t('org.people', { count: count })}</p>}
            <Link to={`/w/${workspaceId}/directory/teams/${team.id}`}>{t('teams.open')}</Link>
          </li>
        )
      })}
    </ul>
  )
}

/** The Teams the viewer may put people into: every active Team for an owner/admin, only the ones they manage for a Team manager. */
function useAssignableTeams(workspaceId: string): Team[] {
  const session = useSession()
  const role = useWorkspaceRole(workspaceId)
  const space = useQuery(queries.space(workspaceId))
  const people = usePeople(workspaceId)
  const active = activeTeams(space.data?.teams ?? [])
  const manager = isWorkspaceManager(role)
  const mine = new Set((people.data ?? []).find((person) => person.userId === session.data?.id)?.teams.map((team) => team.id) ?? [])
  const candidates = manager ? [] : active.filter((team) => mine.has(team.id))
  const rosters = useQueries({ queries: candidates.map((team) => queries.adminTeamMembers(workspaceId, team.id)) })
  if (manager) return active
  return candidates.filter((_, index) => rosters[index]?.data?.some((member) => member.userId === session.data?.id && member.role === 'MANAGER'))
}

function MembersDirectory() {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const role = useWorkspaceRole(workspaceId)
  const manager = isWorkspaceManager(role)
  const people = usePeople(workspaceId)
  const space = useQuery(queries.space(workspaceId))
  const assignable = useAssignableTeams(workspaceId)
  // The search text is kept for this history entry in this tab only (never in the address), so Back returns to it.
  const memory = useMemberSearchMemory(workspaceId, people.isSuccess)
  const { query, setQuery } = memory
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [assigning, setAssigning] = useState(false)
  // The selection stays while the result is on screen, and is cleared when the dialog closes after a run.
  const [finished, setFinished] = useState(false)
  const selectAll = useRef<HTMLInputElement>(null)
  const everyone = people.data ?? []
  const view: 'all' | 'none' | 'removed' = manager && params.get('state') === 'removed' ? 'removed' : params.get('team') === 'none' ? 'none' : 'all'
  const roleFilter = manager ? params.get('role') ?? '' : ''
  const teamFilter = params.get('in') ?? ''
  const active = everyone.filter((person) => person.state === 'ACTIVE')
  const counts = { all: active.length, none: active.filter((person) => person.teams.length === 0).length, removed: everyone.length - active.length }
  // Without the people read, a tab carries its name alone: "All 0" would be a claim (UI-2 R-7).
  const tab = (key: 'members.filter.all' | 'members.filter.none' | 'members.filter.removed', count: number) => t(key, { count: people.data ? count : '' }).trim()
  const needle = query.trim().toLowerCase()
  const shown = everyone.filter((person) => {
    if (view === 'removed' ? person.state === 'ACTIVE' : person.state !== 'ACTIVE') return false
    if (view === 'none' && person.teams.length > 0) return false
    if (roleFilter && person.role !== roleFilter) return false
    if (teamFilter && view !== 'none' && !person.teams.some((team) => team.id === teamFilter)) return false
    if (!needle) return true
    return person.displayName.toLowerCase().includes(needle) || person.email.toLowerCase().includes(needle)
  })
  const selectable = assignable.length > 0 && view !== 'removed'
  const chosen = shown.filter((person) => picked.has(person.userId))
  const selectableRows = shown.filter((person) => person.state === 'ACTIVE')
  function setParam(key: string, value: string | null) {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next, { replace: true })
  }
  function setView(next: string) {
    const params2 = new URLSearchParams(params)
    params2.delete('team')
    params2.delete('state')
    if (next === 'none') params2.set('team', 'none')
    if (next === 'removed') params2.set('state', 'removed')
    setParams(params2, { replace: true })
  }
  return (
    <div className="page-scroll teams-page" ref={memory.rootRef} onScroll={memory.onScroll} onClickCapture={memory.onClickCapture}>
      <header className="page-intro">
        <h1>{view === 'none' ? t('teams.unaffiliated') : t('teams.members')}</h1>
        <p className="hint">{t('members.lead')}</p>
        {manager ? <OpenCreate kind="invite" label={t('create.invite')} /> : null}
      </header>
      <Tabs
        tabs={[
          { id: 'all', label: tab('members.filter.all', counts.all) },
          { id: 'none', label: tab('members.filter.none', counts.none) },
          ...(manager ? [{ id: 'removed', label: tab('members.filter.removed', counts.removed) }] : []),
        ]}
        value={view}
        onChange={setView}
      />
      <div className="row-actions members-filters">
        <FieldSearch label={t('teams.search')} value={query} onChange={setQuery} />
        {manager ? (
          <Select aria-label={t('members.col.role')} value={roleFilter} onChange={(event) => setParam('role', event.target.value || null)}>
            <option value="">{t('members.filter.role')}</option>
            {(['OWNER', 'ADMIN', 'MEMBER'] as const).map((value) => <option key={value} value={value}>{t(`admin.role.${value}`)}</option>)}
          </Select>
        ) : null}
        {view !== 'none' ? (
          <Select aria-label={t('members.col.teams')} value={teamFilter} onChange={(event) => setParam('in', event.target.value || null)}>
            <option value="">{t('members.filter.team')}</option>
            {activeTeams(space.data?.teams ?? []).map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
          </Select>
        ) : null}
      </div>
      {selectable ? (
        <div className="batch-bar" role="group" aria-label={t('batch.assign')}>
          <label className="switch-line">
            <input
              ref={selectAll}
              type="checkbox"
              aria-label={t('batch.selectAll')}
              checked={selectableRows.length > 0 && selectableRows.every((person) => picked.has(person.userId))}
              onChange={(event) => setPicked(event.target.checked ? new Set(selectableRows.map((person) => person.userId)) : new Set())}
            />
            <span>{chosen.length > 0 ? t('batch.selected', { count: chosen.length }) : t('batch.select')}</span>
          </label>
          {chosen.length > 0 ? (
            <>
              <Button type="button" onClick={() => setAssigning(true)}>{t('batch.assign')}</Button>
              <Button type="button" variant="secondary" onClick={() => { setPicked(new Set()); selectAll.current?.focus() }}>{t('batch.clear')}</Button>
            </>
          ) : null}
        </div>
      ) : null}
      {people.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {people.isError ? <QueryError query={people} message={t('error.generic')} compact /> : null}
      {/* With nothing held (refused, or not read yet) an empty list would read as "no members". */}
      {people.data ? (
        <PeopleList
          people={shown}
          workspaceId={workspaceId}
          adminColumns={manager}
          selection={selectable ? { picked, toggle: (id) => setPicked((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next }) } : undefined}
        />
      ) : null}
      <BatchAssignDialog
        open={assigning}
        workspaceId={workspaceId}
        people={chosen}
        teams={assignable}
        onClose={() => {
          setAssigning(false)
          if (!finished) return
          setPicked(new Set())
          setFinished(false)
          // The button that opened it goes with the selection: the keyboard stays at the list, on "select all".
          setTimeout(() => selectAll.current?.focus())
        }}
        onDone={() => setFinished(true)}
      />
    </div>
  )
}

type TeamTab = 'members' | 'projects' | 'work' | 'channels'

function TeamDetail({ teamId }: { teamId: string }) {
  const { t, locale } = useI18n()
  const { workspaceId = '' } = useParams()
  const session = useSession()
  const role = useWorkspaceRole(workspaceId)
  const space = useQuery(queries.space(workspaceId))
  const roster = useQuery(queries.adminTeamMembers(workspaceId, teamId))
  const projects = useQuery(queries.teamProjects(workspaceId, teamId))
  const [tab, setTab] = useState<TeamTab>('members')
  const departments = useQuery(queries.departments(workspaceId))
  const team = space.data?.teams.find((item) => item.id === teamId)
  const teamDepartmentPath = departmentPath(departments.data ?? [], team?.departmentId ?? null)
  const archived = isArchivedTeam(team)
  const workspaceManager = isWorkspaceManager(role)
  const manages = (roster.data ?? []).some((member) => member.userId === session.data?.id && member.role === 'MANAGER')
  const canManage = workspaceManager || manages
  const channels = (space.data?.channels ?? []).filter((channel) => channel.teamId === teamId)
  if (space.isSuccess && !team) return <p className="hint">{t('notFound')}</p>
  const counted = (label: string, count: number | undefined) => (count === undefined ? label : `${label} ${count}`)
  return (
    <div className={archived ? 'page-scroll teams-page team-is-archived' : 'page-scroll teams-page'}>
      <header className="page-intro">
        <h1>
          {team?.name ?? t('loading')}
          {team ? <> <FavoriteButton workspaceId={workspaceId} kind="TEAM" targetId={team.id} label={team.name} /></> : null}
          {archived ? <> <Badge>{t('teams.archivedTag')}</Badge></> : null}
          {manages ? <> <Badge tone="accent">{t('teamPage.iManage')}</Badge></> : null}
        </h1>
        {team ? (
          <p className="team-location">
            <span className="hint">{teamDepartmentPath.length > 0 ? `${t('teams.all.path')}: ${teamDepartmentPath.join(' › ')}` : t('teams.unplacedTeam')}</span>
            <Link to={`/w/${workspaceId}/directory?focus=team:${team.id}`}>{t('teams.viewInOrg')}</Link>
          </p>
        ) : null}
        {team?.description ? <div className="team-description"><ShortMarkdownView source={team.description} /></div> : null}
        {roster.data && projects.data ? (
          <p className="hint team-summary">
            {t('teamPage.summary', { members: roster.data.length, projects: projects.data.length, channels: channels.length })}
          </p>
        ) : null}
      </header>
      {archived && team ? (
        <section className="card settings-card team-archived-banner" role="status">
          <p>{t('teams.archived.banner', { date: formatStamp(team.archivedAt ?? '', locale) })}</p>
          {workspaceManager ? <RestoreTeamButton workspaceId={workspaceId} team={team} /> : null}
        </section>
      ) : null}
      <Tabs
        tabs={[
          { id: 'members', label: counted(t('teams.tab.members'), roster.data?.length) },
          { id: 'projects', label: counted(t('teams.tab.projects'), projects.data?.length) },
          { id: 'work', label: t('teamPage.tab.work') },
          { id: 'channels', label: counted(t('teamPage.tab.channels'), space.isSuccess ? channels.length : undefined) },
        ]}
        value={tab}
        onChange={(id) => setTab(id as TeamTab)}
      />
      {tab === 'members' ? <TeamMembersPanel workspaceId={workspaceId} teamId={teamId} archived={archived} canManage={canManage} showWorkspaceRole={workspaceManager} /> : null}
      {tab === 'projects' ? <TeamProjectsTab workspaceId={workspaceId} teamId={teamId} /> : null}
      {tab === 'work' ? <div className="team-work-tab"><Work target={{ kind: 'TEAM', workspaceId, teamId }} title={team?.name} /></div> : null}
      {tab === 'channels' ? <TeamChannelsTab workspaceId={workspaceId} channels={channels} archived={archived} /> : null}
      {tab === 'members' && canManage && team && !archived ? <TeamInfoForm key={team.id} workspaceId={workspaceId} team={team} /> : null}
      {tab === 'members' && canManage && team && !archived ? (
        <TeamArchiveSection workspaceId={workspaceId} team={team} canArchive={workspaceManager} channelCount={channels.length} memberCount={roster.data?.length ?? 0} />
      ) : null}
    </div>
  )
}

function PeopleList({
  people,
  workspaceId,
  selection,
  adminColumns = false,
}: {
  people: WorkspacePerson[]
  workspaceId: string
  selection?: { picked: Set<string>; toggle: (id: string) => void }
  /** Workspace role and state, shown to owners and admins only. */
  adminColumns?: boolean
}) {
  const { t } = useI18n()
  const space = useQuery(queries.space(workspaceId))
  const departments = useQuery(queries.departments(workspaceId))
  // A Team is told apart by the department above it (two Teams may share a name).
  const pathOf = (teamId: string) => {
    const team = space.data?.teams.find((item) => item.id === teamId)
    return departmentPath(departments.data ?? [], team?.departmentId ?? null).join(' › ')
  }
  if (people.length === 0) return <p className="hint">{t('members.empty')}</p>
  return (
    <ul className="plain-list">
      {people.map((person) => (
        <li key={person.userId} className="person-line" data-person-id={person.userId}>
          {selection ? (
            <input
              type="checkbox"
              aria-label={`${t('batch.select')} ${person.displayName}`}
              disabled={person.state !== 'ACTIVE'}
              title={person.state !== 'ACTIVE' ? t('batch.notSelectable') : undefined}
              checked={selection.picked.has(person.userId)}
              onChange={() => selection.toggle(person.userId)}
            />
          ) : null}
          <PersonButton workspaceId={workspaceId} person={person} />
          {person.state === 'ACTIVE' ? (
            <span className="hint person-teams">
              {person.teams.length === 0
                ? t('teams.noTeam')
                : person.teams.map((team) => {
                    const path = pathOf(team.id)
                    return <span key={team.id} className="person-team">{team.name}{path ? <small> · {path}</small> : null}</span>
                  })}
            </span>
          ) : null}
          {adminColumns ? (
            <span className="hint person-admin">
              {t(`admin.role.${person.role as 'OWNER' | 'ADMIN' | 'MEMBER'}`)} · {t(`members.state.${person.state as 'ACTIVE' | 'INACTIVE'}`)}
            </span>
          ) : null}
          <AddToTeam workspaceId={workspaceId} person={person} />
        </li>
      ))}
    </ul>
  )
}

function AddToTeam({ workspaceId, person }: { workspaceId: string; person: WorkspacePerson }) {
  const { t } = useI18n()
  const role = useWorkspaceRole(workspaceId)
  const space = useQuery(queries.space(workspaceId))
  const queryClient = useQueryClient()
  const [teamId, setTeamId] = useState('')
  // The Team somebody else put the person in first: its role stays, and the sentence says so after the list is read again.
  const [keptIn, setKeptIn] = useState('')
  const { perform, busy, error, dialog } = useAdminAction()
  const teams = useMemo(() => activeTeams(space.data?.teams ?? []).filter((team) => !person.teams.some((item) => item.id === team.id)), [space.data, person.teams])
  if (!isWorkspaceManager(role) || person.state !== 'ACTIVE' || (teams.length === 0 && !keptIn)) return null
  // Nothing is chosen for the person: a Team can give access to Projects.
  const picked = teams.some((team) => team.id === teamId) ? teamId : ''
  const name = teams.find((team) => team.id === picked)?.name ?? ''
  const add = () => void perform(
    async () => {
      setKeptIn('')
      try {
        await api.addTeamMember(workspaceId, picked, person.userId, 'MEMBER', null)
      } catch (caught) {
        if (!isApiError(caught) || caught.code !== 'version_conflict') throw caught
        setKeptIn(name)
      }
    },
    async () => {
      setTeamId('')
      await queryClient.invalidateQueries({ queryKey: queryKeys.people(workspaceId) })
      await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
    },
  )
  return (
    <>
      {keptIn ? <p className="callout" role="status">{t('teams.addTo.kept', { team: keptIn })}</p> : null}
      {teams.length > 0 ? <span className="row-actions">
        <Select aria-label={t('teams.addTo')} value={picked} disabled={busy} onChange={(event) => setTeamId(event.target.value)}>
          <option value="">{t('teams.addTo.choose')}</option>
          {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </Select>
        <Button type="button" variant="secondary" disabled={busy || !picked} onClick={add}>{t('teams.addTo')}</Button>
      </span> : null}
      {picked ? <AddImpact workspaceId={workspaceId} teamId={picked} /> : null}
      {/* Somebody else's change is not a failure of this one: the yellow note of board E4. */}
      {error ? <p className={error === t('conflict.reloaded') ? 'conflict' : 'form-error'} role="alert">{error}</p> : null}
      {dialog}
    </>
  )
}

function FieldSearch({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  )
}
