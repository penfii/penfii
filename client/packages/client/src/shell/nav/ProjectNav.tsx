import { LazyDocTree as DocTree, preloadDocTree } from '../../modules/docs/LazyDocTree'
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Channel, Project } from '@penfii/contracts'
import { Link, NavLink, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import {
visibleSlice
} from '../chatGroups'
import { useI18n } from '../../i18n/I18nProvider'
import { canManageChannelSettings, isWorkspaceManager } from '../../modules/spaces/capabilities'
import { useWorkspaceRole } from '../../modules/spaces/useWorkspaceRole'
import { useCreate } from '../create'
import { ChannelLink } from './ChatNav'
import { SidebarSection } from './SidebarSection'
import { navFoldKey } from '../layoutPrefs'
import { ArchivedChannelsGroup } from './ArchivedChannelsGroup'
import { isArchived } from '../../modules/spaces/lifecycle'
import { FavoriteButton } from '../../modules/personal/SavedButtons'
import { queries } from '../../data/queries'
import { myProjects } from '../../pages/projectsModel'

export const projectViews = [
  ['overview', 'shell.project.overview'],
  ['work', 'shell.project.work'],
  ['planning', 'shell.project.planning'],
  ['timeline', 'shell.project.timeline'],
  ['docs', 'shell.project.docs'],
  ['chat', 'shell.project.chat'],
] as const

/** How many participating Projects the list shows before "all"; every favorite is always shown. A density choice, not a limit on what can be reached. */
const NAV_PROJECT_LIMIT = 8

/**
 * The Projects Context Nav, outside any one Project: shortcuts first (My work, All projects), then the Projects the
 * person takes part in with the starred ones first. Projects the person is not in, and Teams, are reached from All
 * projects and from the global Teams.
 */
export function ProjectList({ workspaceId, apiProjects: read, loading = false }: { workspaceId: string; apiProjects: Project[] | undefined; loading?: boolean }) {
  const apiProjects = read ?? []
  const { t } = useI18n()
  const open = useCreate()
  const location = useLocation()
  const [params] = useSearchParams()
  const favorites = useQuery({ ...queries.favorites(workspaceId), enabled: workspaceId.length > 0 })
  // Creating a Project is for a Workspace owner or admin.
  const canCreate = isWorkspaceManager(useWorkspaceRole(workspaceId))
  const mine = myProjects(apiProjects, favorites.data ?? [])
  const total = mine.favorites.length + mine.others.length
  // Every favorite is listed; the other Projects fill the rest of the usual length.
  const room = Math.max(NAV_PROJECT_LIMIT - mine.favorites.length, 0)
  const hidden = mine.others.length - Math.min(room, mine.others.length)
  const base = `/w/${workspaceId}/projects`
  const atProjects = location.pathname === base
  const browsing = params.get('browse') === 'all'
  return (
    <>
      {canCreate ? <button type="button" className="nav-add" onClick={() => open('project')}>+ {t('shell.projects.new')}</button> : null}
      <section className="tree-block" aria-label={t('projects.nav.shortcuts')}>
        <ul>
          <li><NavLink className="tree-link" to={`/w/${workspaceId}/my-work`}>{t('shell.projects.tasks')}</NavLink></li>
          <li>
            <Link className={atProjects && browsing ? 'tree-link active' : 'tree-link'} aria-current={atProjects && browsing ? 'page' : undefined} to={`${base}?browse=all`}>{t('shell.projects.all')}</Link>
          </li>
        </ul>
      </section>
      <section className="tree-block">
        <h3>
          <Link className={atProjects && !browsing ? 'tree-heading-link active' : 'tree-heading-link'} aria-current={atProjects && !browsing ? 'page' : undefined} to={base}>
            {t('shell.projects.mine')} {read ? <span className="list-count">{total}</span> : null}
          </Link>
        </h3>
        {loading && !read ? <p className="tree-empty" role="status">{t('loading')}</p> : null}
        {read && total === 0 ? <p className="tree-empty">{apiProjects.length === 0 ? t('tree.emptyProjects') : t('projects.nav.empty')}</p> : null}
        <ul>
          {mine.favorites.map((project) => (
            <li key={project.id}>
              <NavLink className="tree-link" to={`${base}/${project.id}`}>
                <span className="tree-star" role="img" aria-label={t('projects.favorite')}>★</span>
                {project.name}
              </NavLink>
            </li>
          ))}
          {mine.others.slice(0, room).map((project) => (
            <li key={project.id}>
              <NavLink className="tree-link" to={`${base}/${project.id}`}>{project.name}</NavLink>
            </li>
          ))}
        </ul>
        {hidden > 0 ? <Link className="tree-more" to={base}>{t('projects.nav.more', { count: total })}</Link> : null}
      </section>
    </>
  )
}

export function ProjectNav({
  workspaceId,
  projectId,
  channels,
  canCreate,
  projectCanManage,
  participating,
  listed = true,
  projectRecord,
  channelsUnread,
}: {
  workspaceId: string
  projectId: string
  /** The Project itself, for its archived state. */
  projectRecord?: Project
  channels: Channel[]
  /** Set while there is no list of channels yet: "none" is said only of a list that was read. */
  channelsUnread?: 'loading' | 'failed'
  canCreate: boolean
  projectCanManage: boolean
  participating: boolean
  /** Whether the Space lists the Project. Its documents and channels are shown (and read) only then. */
  listed?: boolean
}) {
  const { t } = useI18n()
  const open = useCreate()
  const navigate = useNavigate()
  const workspaceRole = useWorkspaceRole(workspaceId)
  const location = useLocation()
  const [params] = useSearchParams()
  const { conversationId } = useParams()
  const docsHere = location.pathname.includes(`/projects/${projectId}/docs`)
  const [channelsExpanded, setChannelsExpanded] = useState(false)
  // The Docs tree is a chunk of its own: its read and its code start here, together, instead of one after the other (PFI-176).
  const docsListed = listed && participating
  useQuery({ ...queries.docTree(workspaceId, projectId), enabled: docsListed })
  useEffect(() => {
    if (docsListed) preloadDocTree()
  }, [docsListed])
  // While the Project is archived every channel of it is read-only and none is "active": all of them are in the archived group.
  const projectArchived = isArchived(projectRecord)
  const allProjectChannels = channels.filter((channel) => channel.projectId === projectId)
  const archivedProjectChannels = allProjectChannels.filter((channel) => projectArchived || isArchived(channel))
  const projectChannels = allProjectChannels.filter((channel) => !archivedProjectChannels.includes(channel))
  const unread = projectChannels.reduce((sum, channel) => sum + channel.unreadCount, 0)
  // A Project the person does not take part in has no inside to navigate: only the way back to the list.
  if (!participating) return <NavLink className="tree-link" to={`/w/${workspaceId}/projects`}>{t('nav.projects')}</NavLink>
  const docId = params.get('doc')
  const openChannel = projectChannels.find((channel) => channel.conversationId === conversationId)
  const channelRow = (channel: Channel) => (
    <ChannelLink workspaceId={workspaceId} channel={channel} to={`/w/${workspaceId}/projects/${projectId}/chat/${channel.conversationId}`} canManageSettings={canManageChannelSettings(channel, workspaceRole, { canManage: projectCanManage })} />
  )
  return (
    <div className="nav-collapse-body" id="nav-collapse-body">
      <NavLink className="tree-link nav-back" to={`/w/${workspaceId}/projects`}>{t('nav.projects')}</NavLink>
      <ul>
        {projectViews.filter(([id]) => id !== 'docs' && id !== 'chat').map(([id, label]) => (
          <li key={id}>
            <NavLink className="tree-link" end={id === 'overview'} to={id === 'overview' ? `/w/${workspaceId}/projects/${projectId}` : `/w/${workspaceId}/projects/${projectId}/${id}`}>
              <span className="nav-name">{t(label)}</span>
            </NavLink>
          </li>
        ))}
      </ul>
      {listed ? (
        <>
          <DocTree
            workspaceId={workspaceId}
            projectId={projectId}
            sidebar={{ fold: 'project-docs', title: t('shell.project.docs'), homeCurrent: docsHere && !docId && params.get('draft') !== '1' }}
            selectedId={docsHere && docId !== 'new' ? docId : null}
            onSelect={(pageId, options) => {
              const next = new URLSearchParams()
              if (pageId) next.set('doc', pageId)
              if (pageId && options?.edit) next.set('edit', '1')
              const query = next.toString()
              void navigate(`/w/${workspaceId}/projects/${projectId}/docs${query ? `?${query}` : ''}`)
            }}
            onDraft={(parentId) => {
              const next = new URLSearchParams({ draft: '1' })
              if (parentId) next.set('parent', parentId)
              void navigate(`/w/${workspaceId}/projects/${projectId}/docs?${next.toString()}`)
            }}
          />
          <SidebarSection
            foldKey={navFoldKey(workspaceId, 'project-chat')}
            title={t('shell.project.chat')}
            badge={unread}
            add={canCreate ? { label: t('shell.channel.create'), items: [{ id: 'channel', label: t('shell.channel.create'), run: () => open('channel', projectId) }] } : undefined}
            current={openChannel ? channelRow(openChannel) : undefined}
            // "No channels you can see" is false while archived channels are listed right below: the group says what there is (PFI-178).
            state={channelsUnread === 'loading' ? { kind: 'loading' } : !channelsUnread && projectChannels.length === 0 && archivedProjectChannels.length === 0 ? { kind: 'empty', message: t('shell.project.noChannels') } : undefined}
          >
            {(() => {
              const slice = visibleSlice(projectChannels, channelsExpanded, (channel) => channel.unreadCount > 0, undefined, (channel) => channel.id === openChannel?.id)
              const row = (channel: (typeof projectChannels)[number]) => (
                <li key={channel.id}>
                  {channelRow(channel)}
                  <FavoriteButton workspaceId={workspaceId} kind="CHANNEL" targetId={channel.id} label={`# ${channel.name}`} className="icon-add tree-favorite" />
                </li>
              )
              return (
                <>
                  <ul>{slice.shown.map(row)}</ul>
                  {slice.pinned ? <ul className="tree-pinned">{row(slice.pinned)}</ul> : null}
                  {slice.more > 0 || (channelsExpanded && projectChannels.length > 10) ? (
                    <button type="button" className="tree-more" onClick={() => setChannelsExpanded((value) => !value)}>
                      {channelsExpanded ? t('shell.chat.less') : t('shell.chat.moreCount', { n: String(slice.more) })}
                    </button>
                  ) : null}
                </>
              )
            })()}
          </SidebarSection>
          <ArchivedChannelsGroup
            workspaceId={workspaceId}
            place={projectId}
            channels={archivedProjectChannels}
            linkOf={(channel) => `/w/${workspaceId}/projects/${projectId}/chat/${channel.conversationId}`}
            canManageSettings={(channel) => canManageChannelSettings(channel, workspaceRole, { canManage: projectCanManage })}
          />
        </>
      ) : null}
    </div>
  )
}
