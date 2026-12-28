import { useRecordVisit } from '../modules/recent/useRecordVisit'
import { useEffect, useRef, type ReactNode } from 'react'
import { notify } from '../design/notices'
import { clearProjectGone, useProjectGoneAt } from '../modules/work/projectGone'
import { QueryError, lostRead } from '../ui/QueryError'
import { DocsScreen } from '../modules/docs/DocsScreen'
import { Link, NavLink, Navigate, useParams, useSearchParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { EmptyState } from '../design/ui'
import { ProjectArchivedBanner } from '../modules/spaces/ArchivedBanner'
import { ArchivedChip } from '../modules/spaces/ArchivedChip'
import { AccessEnded } from '../ui/AccessEnded'
import { planningScope, unsentTextsUnder, useStoredTexts } from '../app/unsent'
import { JoinGuideBody, joinGuideIsGone, useJoinGuide } from '../modules/spaces/JoinGuide'
import { isArchived } from '../modules/spaces/lifecycle'
import { SpaceUnavailable } from '../modules/spaces/SpaceUnavailable'
import { useI18n } from '../i18n/I18nProvider'
import { previewSlots } from '../preview/slots'
import { queries } from '../data/queries'
import { MemberStack } from '../modules/people/MemberStack'
import { useTicketPanel } from '../modules/work/panelParam'
import { Work } from '../modules/work/Work'
import { PlanningPage } from '../modules/work/PlanningPage'
import { FavoriteButton } from '../modules/personal/SavedButtons'
import { PinsPanel } from '../modules/personal/PinsPanel'
import { WatchButton } from '../modules/attention/WatchButton'
import { ProjectSettings, SettingsLink } from '../modules/attention/ProjectSettings'
import { StatusSummary } from '../modules/work/ReportPanels'
import { TimelinePage } from '../modules/work/Timeline'
import { useProjectLive } from '../modules/work/live'
import { ConversationFrame } from './SpacePage'
import { ProjectIndex } from './ProjectIndex'
import { WorkflowEditor } from '../modules/work/WorkflowEditor'
import { ProjectTitle, useRecordProjectVisit } from './ProjectSwitcher'
import { useSession } from '../modules/identity'
import { TeamRoleNote } from './TeamRoleNote'

export function ProjectsPage() {
  const { workspaceId = '', projectId, view } = useParams()
  const [params] = useSearchParams()
  if (!projectId) {
    return <ProjectIndex workspaceId={workspaceId} />
  }
  // The tab that used to be named Board is Work now; old links keep working.
  if (view === 'board') return <Navigate to={`/w/${workspaceId}/projects/${projectId}/work${params.toString() ? `?${params.toString()}` : ''}`} replace />
  const screen = view === 'work' || view === 'planning' || view === 'settings' || view === 'timeline' || view === 'docs' || view === 'chat' || view === 'workflow' ? view : 'overview'
  return <ProjectScreen workspaceId={workspaceId} projectId={projectId} view={screen} />
}

export function ProjectChannelPage() {
  const { workspaceId = '', projectId = '' } = useParams()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const project = space.data?.projects.find((item) => item.id === projectId)
  if (project?.participating === false) return <NotParticipating workspaceId={workspaceId} projectId={projectId} name={project.name} teamIds={project.teamIds} archived={isArchived(project)} />
  return <ConversationFrame />
}

/**
 * A Project is found by everyone in the Workspace but opened only by its participants: say so, with nothing to create.
 * When one of my Teams is linked to it, that Team has no role there (a role would let me in): say which (PR-01). Who the
 * Project's own admins are is not given to a non-participant; what is given is who to ask in the Workspace (its owners and
 * admins, PFI-124) and a message to them that is written for the person and never sent by itself.
 */
function NotParticipating({ name, workspaceId, projectId, teamIds = [], archived = false }: { name?: string; workspaceId: string; projectId: string; teamIds?: string[]; archived?: boolean }) {
  const { t } = useI18n()
  const session = useSession()
  const people = useQuery({ ...queries.people(workspaceId), enabled: workspaceId.length > 0 && teamIds.length > 0 })
  const guide = useJoinGuide(projectId)
  const mine = (people.data ?? []).find((person) => person.userId === session.data?.id)?.teams ?? []
  const linked = mine.filter((team) => teamIds.includes(team.id)).map((team) => team.name)
  const body = linked.length > 0 ? t('projects.notParticipating.teamWithoutRole', { teams: linked.join(', ') }) : t('projects.notParticipating.body')
  // The guide is for a Project that exists and is not in the trash; for anything else it is the usual "not found" (no contact, no hint).
  if (joinGuideIsGone(guide.error)) return <><ProjectGone workspaceId={workspaceId} /><UnsentPlanning projectId={projectId} /></>
  return (
    <div className="page-scroll">
      <header className="page-intro">
        <h1>{name ?? ''}{archived || guide.data?.archived ? <ArchivedChip /> : null}</h1>
      </header>
      <section className="empty-state life-guide-screen">
        <h2>{t('projects.notParticipating.title')}</h2>
        <p>{body}</p>
        <JoinGuideBody workspaceId={workspaceId} projectId={projectId} projectName={name ?? guide.data?.name ?? ''} />
        <div className="empty-actions">
          <Link className="btn btn-secondary" to={`/w/${workspaceId}/projects?browse=all`}>{t('projects.backToAll')}</Link>
        </div>
      </section>
      <UnsentPlanning projectId={projectId} />
    </div>
  )
}

/** For a Project that cannot be opened at this address, whether it is gone or never was one: which of the two is not told. */
function ProjectGone({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  return (
    <EmptyState title={t('projects.gone.title')} body={t('projects.gone.body')}>
      <Link className="btn btn-secondary" to={`/w/${workspaceId}/projects?browse=all`}>{t('projects.backToAll')}</Link>
    </EmptyState>
  )
}

/**
 * The Sprint goals and Milestone descriptions typed and not saved. When the Project closes to the person or goes to the trash,
 * another screen takes the place of an open Planning page, and that text must not vanish with it (PFI-241).
 */
function UnsentPlanning({ projectId }: { projectId: string }) {
  const { t } = useI18n()
  const texts = useStoredTexts(() => unsentTextsUnder(planningScope(projectId, '')))
  return texts.length > 0 ? <AccessEnded title={t('planning.unsent.title')} body={t('planning.unsent.body')} texts={texts} /> : null
}

const PROJECT_TABS = [
  ['overview', 'shell.project.overview'],
  ['work', 'shell.project.work'],
  ['planning', 'shell.project.planning'],
  ['timeline', 'shell.project.timeline'],
  ['docs', 'shell.project.docs'],
  ['chat', 'shell.project.chat'],
] as const

/**
 * The Project's actions beside its name (frame 2.1): Favorite and Watch (`children`), the members, the settings button (for
 * people who manage the Project) and the primary action. They never shrink or cut their labels; where the name needs the
 * width they move to their own line, and on a narrow phone the primary action takes a line of its own.
 */
function ProjectHeaderActions({ workspaceId, projectId, canEdit, children }: { workspaceId: string; projectId: string; canEdit: boolean; children: ReactNode }) {
  const { t } = useI18n()
  const members = useQuery(queries.projectMembers(projectId))
  const { openCreate } = useTicketPanel()
  return (
    <div className="project-title-right">
      {children}
      <MemberStack members={members.data ?? []} />
      <SettingsLink workspaceId={workspaceId} projectId={projectId} />
      {canEdit ? (
        <button type="button" className="btn btn-primary create-ticket" onClick={() => openCreate({ projectId })}>
          <span aria-hidden="true">+</span> {t('work.createTicket')}
        </button>
      ) : null}
    </div>
  )
}

function ProjectScreen({ workspaceId, projectId, view }: { workspaceId: string; projectId: string; view: 'overview' | 'work' | 'planning' | 'settings' | 'timeline' | 'docs' | 'chat' | 'workflow' }) {
  const { t } = useI18n()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const apiProject = space.data?.projects.find((item) => item.id === projectId)
  const name = apiProject?.name
  // On a phone the section strip scrolls sideways: bring the current section into view when it changes.
  const tabs = useRef<HTMLElement>(null)
  useEffect(() => {
    tabs.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [view])
  useRecordProjectVisit(workspaceId, projectId, apiProject !== undefined && apiProject.participating !== false)
  // The server's history of what I opened (PFI-149): any tab of a Project I take part in, never the access notice.
  useRecordVisit(workspaceId, 'PROJECT', projectId, apiProject !== undefined && apiProject.participating !== false)
  // The Project's live feed ended with "not found" (another session moved it to the trash, PFI-178): until the Space has answered
  // after that, the inside is not shown, so none of its reads is made and none answers "not found".
  const goneAt = useProjectGoneAt(projectId)
  const unavailable = goneAt !== undefined && !(apiProject && space.dataUpdatedAt > goneAt)
  useEffect(() => {
    if (goneAt !== undefined && apiProject && space.dataUpdatedAt > goneAt) clearProjectGone(projectId)
  }, [goneAt, apiProject, space.dataUpdatedAt, projectId])
  // Said once, when a Project that was open is no longer in the Space; neither where it went nor who may restore it.
  const wasListed = useRef(false)
  const listedNow = apiProject !== undefined && apiProject.participating !== false
  useEffect(() => {
    if (listedNow) wasListed.current = true
    else if (wasListed.current && space.isSuccess && !apiProject) {
      wasListed.current = false
      notify({ kind: 'info', message: t('life.project.unavailableNow') })
    }
  }, [listedNow, space.isSuccess, apiProject, t])
  // A failed read of the Space is not "still loading".
  if (lostRead(space)) return <div className="page-scroll"><QueryError query={space} /></div>
  if (unavailable || (space.isSuccess && !apiProject)) {
    // A Project in the trash is found by nobody; the people who may restore it are told so, and may.
    return (
      <>
        <SpaceUnavailable kind="PROJECT" id={projectId} workspaceId={workspaceId} fallback={<ProjectGone workspaceId={workspaceId} />} />
        <UnsentPlanning projectId={projectId} />
      </>
    )
  }
  // Until the Space says whether the person takes part, nothing of the inside is asked for.
  if (!apiProject) return <div className="page-scroll"><p className="hint">{t('loading')}</p></div>
  if (apiProject?.participating === false) return <NotParticipating workspaceId={workspaceId} projectId={projectId} name={name} teamIds={apiProject.teamIds} archived={isArchived(apiProject)} />
  const archived = isArchived(apiProject)
  return (
    <div className={view === 'work' ? 'page-scroll board-page project-page' : 'page-scroll project-page'}>
      <header className="page-intro project-header">
        <div className="project-title-row">
          <div className="project-title-left">
            <h1><ProjectTitle workspaceId={workspaceId} projectId={projectId} name={name ?? t('loading')} section={view} projects={space.data?.projects ?? []} />{archived ? <ArchivedChip /> : null}</h1>
          </div>
          {apiProject ? (
            <ProjectHeaderActions workspaceId={workspaceId} projectId={projectId} canEdit={apiProject.canEdit === true && !archived}>
              {archived ? null : <FavoriteButton workspaceId={workspaceId} kind="PROJECT" targetId={projectId} label={name} />}
              <WatchButton kind="PROJECT" targetId={projectId} className="btn watch-chip" />
            </ProjectHeaderActions>
          ) : null}
        </div>
        <nav ref={tabs} className="project-tabs" aria-label={name ?? t('nav.projects')}>
          {(view === 'workflow' ? [...PROJECT_TABS, ['workflow', 'workflow.title'] as const] : PROJECT_TABS).map(([id, key]) => (
            <NavLink key={id} end={id === 'overview'} to={id === 'overview' ? `/w/${workspaceId}/projects/${projectId}` : `/w/${workspaceId}/projects/${projectId}/${id}`}>{t(key)}</NavLink>
          ))}
        </nav>
      </header>
      {archived && view !== 'settings' ? <ProjectArchivedBanner workspaceId={workspaceId} project={{ id: projectId, name: name ?? '', archivedAt: apiProject.archivedAt, archivedBy: apiProject.archivedBy }} canManage={apiProject.canManage === true} /> : null}
      {view === 'overview' ? <Overview workspaceId={workspaceId} projectId={projectId} name={name ?? ''} /> : null}
      {view === 'work' ? <Work key={projectId} target={{ kind: 'PROJECT', workspaceId, projectId }} /> : null}
      {view === 'planning' ? <PlanningPage key={projectId} workspaceId={workspaceId} projectId={projectId} /> : null}
      {view === 'settings' ? <div className="project-pad"><ProjectSettings key={projectId} workspaceId={workspaceId} projectId={projectId} /></div> : null}
      {view === 'timeline' ? <div className="project-pad"><TimelinePage workspaceId={workspaceId} projectId={projectId} /></div> : null}
      {view === 'docs' ? <DocsScreen projectId={projectId} /> : null}
      {view === 'workflow' ? <WorkflowEditor workspaceId={workspaceId} projectId={projectId} /> : null}
      {view === 'chat' ? <ProjectChat workspaceId={workspaceId} projectId={projectId} name={name ?? ''} /> : null}
    </div>
  )
}

function Overview({ workspaceId, projectId, name }: { workspaceId: string; projectId: string; name: string }) {
  const { t, num } = useI18n()
  // The counts below are the Project's Tickets: a change by a teammate or a rule reaches them through the live feed,
  // as it reaches the Board and the Plan.
  useProjectLive(projectId)
  // The counts come from the status summary (also shown below), not from the whole Board (PFI-212).
  const summary = useQuery(queries.projectStatusSummary(projectId))
  const members = useQuery(queries.projectMembers(projectId))
  const count = summary.data?.distribution.total ?? 0
  const progress = count > 0 ? `${Math.round(((summary.data?.distribution.done ?? 0) / count) * 100)}%` : '0%'
  const memberCount = members.data?.length ?? 0
  // Without an answer there is nothing to count: the failure is said instead of 0 %, 0 Tickets and 0 members.
  const failed = summary.isError && !summary.data ? summary : members.isError && !members.data ? members : null
  // A demo build gives its sample Projects an overview of their own; for every other Project this is `null`.
  const demo = previewSlots.overview?.(projectId)
  if (demo) return <>{demo}</>
  return (
    <>
      {failed ? <QueryError query={failed} /> : (
        <div className="metric-row">
          <article className="metric">
            <span>{t('shell.overview.progress')}</span>
            <strong>{progress}</strong>
          </article>
          <article className="metric">
            <span>{t('shell.overview.tasks')}</span>
            <strong>{num(count)}</strong>
          </article>
          <article className="metric">
            <span>{t('shell.overview.members')}</span>
            <strong>{num(memberCount)}</strong>
          </article>
        </div>
      )}
      <TeamRoleNote workspaceId={workspaceId} projectId={projectId} />
      {/* Where the Project stands comes before the notes and pins, which change rarely. */}
      <StatusSummary projectId={projectId} />
      <section className="doc-sheet">
        <p>{t('projects.overviewBody', { name })}</p>
        <p><Link className="standalone-link" to={`/w/${workspaceId}/projects/${projectId}/work`}>{t('projects.openBoard')}</Link></p>
        <PinsPanel projectId={projectId} />
      </section>
    </>
  )
}

function ProjectChat({ workspaceId, projectId, name }: { workspaceId: string; projectId: string; name: string }) {
  const { t } = useI18n()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const channels = (space.data?.channels ?? []).filter((channel) => channel.projectId === projectId)
  const preferred = channels.find((channel) => channel.name === name) ?? channels[0]
  if (space.isSuccess && preferred) {
    return <Navigate to={`/w/${workspaceId}/projects/${projectId}/chat/${preferred.conversationId}`} replace />
  }
  if (!space.data) return <p>{t('loading')}</p>
  return <EmptyState title={t('shell.project.chat')} body={t('shell.project.noChannels')} />
}
