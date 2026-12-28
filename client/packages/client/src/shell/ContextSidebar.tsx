import { QueryError } from '../ui/QueryError'
import { ArchivedChip } from '../modules/spaces/ArchivedChip'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useLocation, useParams, useSearchParams } from 'react-router'
import { useI18n } from '../i18n/I18nProvider'
import { queries } from '../data/queries'
import { canCreateChannel, isWorkspaceManager } from '../modules/spaces/capabilities'
import { useWorkspaceRole } from '../modules/spaces/useWorkspaceRole'
import { TeamsNav } from '../pages/TeamsNav'
import { useCreate } from './create'
import { ChatNav } from './nav/ChatNav'
import { ProjectList, ProjectNav, projectViews } from './nav/ProjectNav'
import { DocsNav, HomeNav, InboxNav, SearchNav, SettingsNav } from './nav/SectionNavs'
import { useStacked, useStackedNavHeight } from './stackedNav'

export function ContextSidebar({
  workspaceId,
  section,
  navWidth,
  navMin = 160,
  navMax = 160,
  onResizePointerDown,
  openBrowseByDefault = true,
}: {
  workspaceId: string
  section: string
  navWidth?: number
  navMin?: number
  navMax?: number
  onResizePointerDown?: (event: ReactPointerEvent<HTMLElement>) => void
  openBrowseByDefault?: boolean
}) {
  const { t } = useI18n()
  const { projectId, conversationId } = useParams()
  const [params, setParams] = useSearchParams()
  const space = useQuery(queries.space(workspaceId))
  const workspaceName = useQuery(queries.workspaces()).data?.find((item) => item.id === workspaceId)?.name
  const projectMode = section === 'projects' && Boolean(projectId)
  const projectRecord = projectId ? space.data?.projects.find((item) => item.id === projectId) : undefined
  // With a conversation open the list of conversations folds behind a button on a narrow screen, like a Project's sections.
  const chatMode = section === 'chat' && Boolean(conversationId)
  // Docs and Teams fold behind a bar where the shell stacks, so the page starts right under it.
  const browseMode = section === 'docs' || section === 'teams'
  const collapsible = projectMode || chatMode || browseMode
  const location = useLocation()
  const stacked = useStacked()
  const docId = section === 'docs' ? params.get('doc') : null
  const drafting = section === 'docs' && params.get('draft') === '1'
  const chosen = section === 'teams' || Boolean(docId) || drafting
  const defaultMenuOpen = browseMode && !chosen && openBrowseByDefault
  const docTree = useQuery({ ...queries.docTree(workspaceId), enabled: section === 'docs' && Boolean(docId) })
  const role = useWorkspaceRole(workspaceId)
  const create = useCreate()
  const [menuOpen, setMenuOpenState] = useState(defaultMenuOpen)
  const aside = useRef<HTMLElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const restoreToggleFocus = useRef(false)
  // The list keeps where it was scrolled while it is folded away (it is not rendered then, so the browser forgets it).
  const listScroll = useRef(0)
  const setMenuOpen = (open: boolean) => {
    if (!open && stacked && body.current && body.current.offsetParent !== null) listScroll.current = body.current.scrollTop
    setMenuOpenState(open)
  }
  // A choice (another page, another document) closes the list.
  const place = `${location.pathname}|${docId ?? ''}|${drafting ? 'draft' : ''}`
  useEffect(() => setMenuOpen(defaultMenuOpen), [place]) // eslint-disable-line react-hooks/exhaustive-deps
  // Crossing the stacked width (rotation, a resized window) starts from the same rule: the page first once something is chosen.
  useEffect(() => {
    if (browseMode) setMenuOpen(defaultMenuOpen)
  }, [stacked]) // eslint-disable-line react-hooks/exhaustive-deps
  // Focus never stays on what was just hidden: the list folded away goes back to its toggle; the toggle hidden on a wide
  // screen goes to the current place in the list.
  useLayoutEffect(() => {
    if (restoreToggleFocus.current) {
      restoreToggleFocus.current = false
      toggle.current?.focus({ preventScroll: true })
      return
    }
    const active = document.activeElement
    if (!active || active === document.body) return
    if (stacked && collapsible && !menuOpen && body.current?.contains(active)) toggle.current?.focus()
    if (!stacked && active === toggle.current) aside.current?.querySelector<HTMLElement>('[aria-current="page"], [aria-selected="true"], a, button:not(.nav-menu-toggle)')?.focus()
  }, [menuOpen, stacked, collapsible])
  useLayoutEffect(() => {
    if (menuOpen && stacked && body.current) body.current.scrollTop = listScroll.current
  }, [menuOpen]) // eslint-disable-line react-hooks/exhaustive-deps
  useStackedNavHeight(browseMode && stacked && menuOpen, aside, body)

  function onKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented || !browseMode || !stacked || !menuOpen) return
    const target = event.target as HTMLElement
    // Escape in a rename box or a dialog belongs to them.
    if (target.closest('[role="dialog"]') || (target instanceof HTMLInputElement && !target.classList.contains('doc-tree-search'))) return
    event.preventDefault()
    restoreToggleFocus.current = true
    setMenuOpen(false)
  }

  const currentView = projectViews.find(([id]) => (id === 'overview' ? !/\/projects\/[^/]+\/[^/]+/.test(location.pathname) : location.pathname.includes(`/projects/${projectId ?? ''}/${id}`)))
  const openConversation = space.data?.channels.find((item) => item.conversationId === conversationId)
  const teamId = /\/directory\/teams\/([^/]+)/.exec(location.pathname)?.[1]
  const browseLabel = section === 'docs'
    ? drafting
      ? t('shell.docs.new')
      : docId
        ? (docTree.data?.find((node) => node.id === docId)?.title || t('docs.untitled'))
        : t('shell.docs.home')
    : teamId
      ? (space.data?.teams.find((team) => team.id === teamId)?.name ?? t('nav.teams'))
      : /\/directory\/teams\/?$/.test(location.pathname)
        ? t('teams.all')
        : /\/directory\/members/.test(location.pathname)
          ? t('teams.members')
          : t('teams.org')
  const menuLabel = browseMode ? browseLabel : chatMode ? (openConversation ? `# ${openConversation.name}` : t('nav.chat')) : currentView ? t(currentView[1]) : t('nav.projects')
  const menuName = section === 'docs' ? t('shell.docs.menu') : section === 'teams' ? t('shell.teams.menu') : chatMode ? t('shell.chat.menu') : t('shell.project.menu')
  const title = projectMode
    ? (space.data?.projects.find((item) => item.id === projectId)?.name ?? t('nav.projects'))
    : section === 'home'
      ? t('nav.home')
      : section === 'inbox'
      ? t('nav.inbox')
      : section === 'chat'
        ? t('nav.chat')
        : section === 'projects'
          ? t('nav.projects')
          : section === 'docs'
            ? t('nav.docs')
            : section === 'teams'
              ? t('nav.teams')
              : section === 'search'
                ? t('nav.search')
                : t('nav.settings')
  // The bar's own "+" (stacked only): a new document, or a new Team for those who may create one.
  const barAction = section === 'docs'
    ? { label: t('shell.docs.new'), run: () => { const next = new URLSearchParams(params); next.delete('doc'); next.delete('edit'); next.delete('parent'); next.set('draft', '1'); setParams(next) } }
    : section === 'teams' && isWorkspaceManager(role)
      ? { label: t('create.team'), run: () => create('team') }
      : null

  return (
    <aside ref={aside} id="workspace-nav" aria-label={title} data-section={section} onKeyDown={onKeyDown} className={['workspace-nav', collapsible ? 'is-collapsible' : '', browseMode ? 'is-browse' : '', section === 'home' ? 'is-home' : '', menuOpen ? 'menu-open' : ''].filter(Boolean).join(' ')}>
      <div className="nav-head">
        <div className="nav-titles">
          {workspaceName ? <small className="nav-workspace" title={workspaceName}>{workspaceName}</small> : null}
          {/* Not a heading: it would come before the page's first-level heading in the reading order (A11-17). It names the region. */}
          <p className="nav-title">{title}{projectMode && space.data?.projects.find((item) => item.id === projectId)?.archivedAt ? <ArchivedChip /> : null}</p>
        </div>
        {collapsible ? (
          <button
            ref={toggle}
            type="button"
            className="nav-menu-toggle"
            aria-expanded={menuOpen}
            aria-controls="nav-collapse-body"
            aria-label={`${menuName}: ${menuLabel}`}
            onClick={() => setMenuOpen(!menuOpen)}
          >
            <span className="nav-menu-label">{menuLabel}</span> <span aria-hidden="true">{menuOpen ? '▴' : '▾'}</span>
          </button>
        ) : null}
        {barAction ? <button type="button" className="nav-bar-action" aria-label={barAction.label} title={barAction.label} onClick={barAction.run}>+</button> : null}
      </div>
      {space.isError && (section === 'chat' || section === 'projects') ? <QueryError query={space} compact /> : null}
      {section === 'home' ? <HomeNav workspaceId={workspaceId} /> : null}
      {section === 'inbox' ? <InboxNav workspaceId={workspaceId} /> : null}
      {section === 'chat' ? (
        <div className="nav-collapse-body" id="nav-collapse-body">
          <ChatNav workspaceId={workspaceId} space={space.data} loading={space.isPending} />
        </div>
      ) : null}
      {section === 'projects' && projectId ? (
        <ProjectNav
          workspaceId={workspaceId}
          projectId={projectId}
          channels={space.data?.channels ?? []}
          channelsUnread={space.data ? undefined : space.isPending ? 'loading' : 'failed'}
          projectRecord={projectRecord}
          canCreate={canCreateChannel(undefined, projectRecord) && !projectRecord?.archivedAt}
          projectCanManage={projectRecord?.canManage === true}
          participating={projectRecord?.participating !== false}
          // A Project the Space does not list (in the trash, or gone) has no inside to read, and until the Space has answered nobody knows
          // whether it is listed: the views stay, but its documents and channels are not asked for (the server answers "not found").
          listed={projectRecord !== undefined}
        />
      ) : null}
      {section === 'projects' && !projectId ? <ProjectList workspaceId={workspaceId} apiProjects={space.data?.projects} loading={space.isPending} /> : null}
      {browseMode ? (
        <div ref={body} className="nav-collapse-body" id="nav-collapse-body">
          {section === 'docs' ? <DocsNav workspaceId={workspaceId} /> : <TeamsNav workspaceId={workspaceId} />}
        </div>
      ) : null}
      {section === 'search' ? <SearchNav workspaceId={workspaceId} /> : null}
      {section === 'settings' || section === 'account' ? <SettingsNav workspaceId={workspaceId} /> : null}
      {onResizePointerDown ? (
        <div
          className="resize-handle end"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('layout.resizeContext')}
          title={t('layout.resetWidth')}
          aria-valuemin={navMin}
          aria-valuemax={navMax}
          aria-valuenow={navWidth}
          onPointerDown={onResizePointerDown}
        />
      ) : null}
    </aside>
  )
}
