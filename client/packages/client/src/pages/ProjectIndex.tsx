import { useUrlText } from '../app/useUrlText'
import { Link, useSearchParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import type { FavoriteItem, Project } from '@penfii/contracts'
import { EmptyState } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'
import { queries } from '../data/queries'
import { useCreate } from '../shell/create'
import { isWorkspaceManager } from '../modules/spaces/capabilities'
import { useWorkspaceRole } from '../modules/spaces/useWorkspaceRole'
import { QueryError, lostRead } from '../ui/QueryError'
import { ArchivedChip } from '../modules/spaces/ArchivedChip'
import { JoinContactStack, JoinGuidePopover } from '../modules/spaces/JoinGuide'
import { useOpenSettings } from '../shell/settings/useOpenSettings'
import { FavoriteButton } from '../modules/personal/SavedButtons'
import { browseProjects, joinFilter, myProjects, takesPart, type JoinFilter } from './projectsModel'

/**
 * The Projects entry. By default it is "My projects": the ones the person takes part in, starred ones first. Every
 * Project of the Workspace is still found, by search and filter, in "All projects" (`?browse=all`), which keeps the
 * join state apart from the right to see a Project at all.
 */
export function ProjectIndex({ workspaceId }: { workspaceId: string }) {
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const favorites = useQuery({ ...queries.favorites(workspaceId), enabled: workspaceId.length > 0 })
  const [params] = useSearchParams()
  const { t } = useI18n()
  if (lostRead(space)) return <div className="page-scroll"><QueryError query={space} /></div>
  if (!space.data) return <div className="page-scroll"><p className="hint">{t('loading')}</p></div>
  const projects = space.data.projects
  return params.get('browse') === 'all' ? (
    <AllProjects workspaceId={workspaceId} projects={projects} />
  ) : (
    <MyProjects workspaceId={workspaceId} projects={projects} favorites={favorites.data ?? []} />
  )
}

/** A Project card; its star (beside the link, not in it) adds or removes the Favorite without opening the Project. */
function ProjectCard({ workspaceId, project }: { workspaceId: string; project: Project }) {
  return (
    <li className="project-card-slot">
      <Link className="project-card" to={`/w/${workspaceId}/projects/${project.id}`}>
        <strong>{project.name}</strong>
        {project.ticketPrefix ? <small>{project.ticketPrefix}</small> : null}
      </Link>
      <FavoriteButton workspaceId={workspaceId} kind="PROJECT" targetId={project.id} label={project.name} className="icon-button project-card-favorite" />
    </li>
  )
}

function MyProjects({ workspaceId, projects, favorites }: { workspaceId: string; projects: Project[]; favorites: FavoriteItem[] }) {
  const { t, num } = useI18n()
  const open = useCreate()
  const canCreate = isWorkspaceManager(useWorkspaceRole(workspaceId))
  const mine = myProjects(projects, favorites)
  const count = mine.favorites.length + mine.others.length
  return (
    <div className="page-scroll">
      <header className="page-intro project-index-head">
        <div>
          <h1>{t('shell.projects.mine')}</h1>
          <p>{t('projects.mine.lead')}</p>
        </div>
        <div className="project-index-actions">
          <Link className="btn btn-secondary" to={`/w/${workspaceId}/projects?browse=all`}>{t('projects.browseAll', { count: projects.length })}</Link>
          {canCreate ? <button type="button" className="btn btn-primary" onClick={() => open('project')}>+ {t('shell.projects.new')}</button> : null}
        </div>
      </header>
      {count === 0 ? (
        <EmptyState title={t('projects.mine.emptyTitle')} body={projects.length === 0 ? t('empty.projectsBody') : t('projects.mine.emptyBody', { count: projects.length })}>
          {projects.length > 0 ? <Link className="btn btn-primary" to={`/w/${workspaceId}/projects?browse=all`}>{t('projects.browseAllShort')}</Link> : null}
          {canCreate ? <button type="button" className="btn btn-secondary" onClick={() => open('project')}>+ {t('shell.projects.new')}</button> : null}
        </EmptyState>
      ) : (
        <>
          {mine.favorites.length > 0 ? (
            <section aria-labelledby="mine-favorites">
              <h2 id="mine-favorites" className="project-group-title">{t('projects.favorites')} <span className="list-count">{num(mine.favorites.length)}</span></h2>
              <ul className="project-grid">
                {mine.favorites.map((project) => <ProjectCard key={project.id} workspaceId={workspaceId} project={project} />)}
              </ul>
            </section>
          ) : null}
          {mine.others.length > 0 ? (
            <section aria-labelledby="mine-others">
              <h2 id="mine-others" className="project-group-title">{mine.favorites.length > 0 ? t('projects.otherMine') : t('projects.participatingList')} <span className="list-count">{num(mine.others.length)}</span></h2>
              <ul className="project-grid">
                {mine.others.map((project) => <ProjectCard key={project.id} workspaceId={workspaceId} project={project} />)}
              </ul>
            </section>
          ) : null}
        </>
      )}
    </div>
  )
}

const FILTERS: JoinFilter[] = ['all', 'in', 'out']

function AllProjects({ workspaceId, projects }: { workspaceId: string; projects: Project[] }) {
  const { t, num } = useI18n()
  const [params, setParams] = useSearchParams()
  const query = params.get('q') ?? ''
  const join = joinFilter(params.get('join'))
  const open = useCreate()
  const role = useWorkspaceRole(workspaceId)
  const canCreate = isWorkspaceManager(role)
  const showArchived = params.get('archived') === '1'
  const hasArchived = projects.some((project) => Boolean(project.archivedAt))
  const openSettings = useOpenSettings(workspaceId)
  // The trash link is for the people who run a Project or the Workspace; the server lists only what each may restore.
  const canOpenTrash = isWorkspaceManager(role) || projects.some((project) => project.canManage === true)
  const shown = browseProjects(projects, join, query, showArchived)
  const counts: Record<JoinFilter, number> = {
    all: browseProjects(projects, 'all', query, showArchived).length,
    in: browseProjects(projects, 'in', query, showArchived).length,
    out: browseProjects(projects, 'out', query, showArchived).length,
  }
  // Searching and filtering are this person's own way of looking: they live in the address (replace), never on the server.
  const update = (patch: { q?: string; join?: JoinFilter; archived?: boolean }) =>
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.set('browse', 'all')
      const q = patch.q ?? query
      const nextJoin = patch.join ?? join
      if (q) next.set('q', q)
      else next.delete('q')
      if (nextJoin === 'all') next.delete('join')
      else next.set('join', nextJoin)
      if (patch.archived === true) next.set('archived', '1')
      else if (patch.archived === false) next.delete('archived')
      return next
    }, { replace: true })
  // The box owns what is typed; the address follows it (X2-02).
  const search = useUrlText(query, (q) => update({ q }))
  return (
    <div className="page-scroll">
      <header className="page-intro project-index-head">
        <div>
          <h1>{t('shell.projects.all')}</h1>
          <p>{t('projects.all.lead')}</p>
        </div>
        <div className="project-index-actions">
          <Link className="btn btn-secondary" to={`/w/${workspaceId}/projects`}>{t('projects.backToMine')}</Link>
          {canCreate ? <button type="button" className="btn btn-primary" onClick={() => open('project')}>+ {t('shell.projects.new')}</button> : null}
        </div>
      </header>
      <div className="project-browse-tools">
        <input type="search" className="view-search" aria-label={t('projects.search')} placeholder={t('projects.search')} {...search} />
        {hasArchived ? (
          <label className="filter-choice">
            <input type="checkbox" checked={showArchived} onChange={(event) => update({ archived: event.target.checked })} />
            <span>{t('life.list.showArchived')}</span>
          </label>
        ) : null}
        {canOpenTrash ? <button type="button" className="btn btn-ghost life-trash-link" onClick={() => openSettings('/space-trash')}>{t('life.list.trashLink')} <span aria-hidden="true">→</span></button> : null}
        <div className="view-layouts" role="group" aria-label={t('projects.joinFilter')}>
          {FILTERS.map((item) => (
            <button key={item} type="button" className={item === join ? 'view-layout on' : 'view-layout'} aria-pressed={item === join} onClick={() => update({ join: item })}>
              {t(`projects.join.${item}`)} <span className="list-count">{num(counts[item])}</span>
            </button>
          ))}
        </div>
      </div>
      <p className="hint" role="status">{t('projects.shownCount', { shown: shown.length, total: projects.length })}</p>
      {projects.length === 0 ? (
        <EmptyState title={t('tree.emptyProjects')} body={t('empty.projectsBody')} />
      ) : shown.length === 0 ? (
        <EmptyState title={t('projects.noMatch')} body={t('projects.noMatchBody')}>
          <button type="button" className="btn btn-secondary" onClick={() => setParams({ browse: 'all' }, { replace: true })}>{t('projects.clearFilters')}</button>
        </EmptyState>
      ) : (
        <ul className="result-list project-rows">
          {shown.map((project) => (
            <li key={project.id} className="project-row-slot">
              <Link className="result-hit" to={`/w/${workspaceId}/projects/${project.id}`}>
                <strong>{project.name}{project.archivedAt ? <ArchivedChip /> : null}</strong>
                <small>
                  {project.ticketPrefix ? `${project.ticketPrefix} · ` : ''}
                  {takesPart(project) ? t('projects.participating') : t('projects.joinNeeded')}
                </small>
              </Link>
              {/* Whoever cannot open a Project is told how to ask to join, with the same content as its access screen. */}
              {takesPart(project) ? null : <JoinContactStack project={project} />}
              {takesPart(project) ? null : <JoinGuidePopover workspaceId={workspaceId} projectId={project.id} projectName={project.name} />}
              {/* A Project's inside, and so a shortcut to it, is for its participants. */}
              {takesPart(project) ? <FavoriteButton workspaceId={workspaceId} kind="PROJECT" targetId={project.id} label={project.name} className="icon-button project-row-favorite" /> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
