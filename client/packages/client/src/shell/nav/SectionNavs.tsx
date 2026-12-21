import { settingsGroups } from '../settingsEntries'
import type { SettingsRouteState } from '../settings/useOpenSettings'
import { LazyDocTree as DocTree } from '../../modules/docs/LazyDocTree'
import { Link,NavLink,useLocation,useNavigate,useSearchParams } from 'react-router'
import { inboxSearch,parseInboxLocation } from '../../modules/attention/inboxModel'
import { useUnread } from '../../modules/attention/useUnread'
import { useI18n } from '../../i18n/I18nProvider'
import { SEARCH_TABS } from '../../modules/search/resultHref'
import { searchWithKind } from '../../modules/search/searchQuery'
import { isWorkspaceManager } from '../../modules/spaces/capabilities'
import { useManagesSpaces, useWorkspaceRole } from '../../modules/spaces/useWorkspaceRole'

export function SettingsNav({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const role = useWorkspaceRole(workspaceId)
  const managesSpaces = useManagesSpaces(workspaceId)
  const location = useLocation()
  // Beside a settings screen (Automation) a category opens over that screen, and closing returns to it, as from anywhere
  // else; before, it opened over the workspace home and the screen was lost (PR-30).
  const onSettingsAddress = /\/settings(\/|$)/.test(location.pathname)
  const state: SettingsRouteState | undefined = onSettingsAddress ? undefined : { settingsBackground: { pathname: location.pathname, search: location.search, hash: location.hash } }
  return (
    <>
      {settingsGroups(isWorkspaceManager(role), workspaceId, managesSpaces).map((group) => (
        <section key={group.id} className="tree-block">
          <h3>{t(group.heading)}</h3>
          <ul>
            {group.entries.map((entry) => (
              <li key={entry.id}><NavLink end={entry.end} className="tree-link" to={entry.screen ?? `/w/${workspaceId}/settings${entry.path}`} state={entry.screen ? undefined : state}>{t(entry.label)}</NavLink></li>
            ))}
          </ul>
        </section>
      ))}
    </>
  )
}

export function HomeNav({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  return (
    <ul>
      <li><NavLink className="tree-link" to={`/w/${workspaceId}/inbox`}>{t('nav.inbox')}</NavLink></li>
      <li><NavLink className="tree-link" to={`/w/${workspaceId}/my-work`}>{t('shell.projects.tasks')}</NavLink></li>
      <li><NavLink className="tree-link" to={`/w/${workspaceId}/saved`}>{t('shell.saved')}</NavLink></li>
      <li><NavLink className="tree-link" to={`/w/${workspaceId}/drafts`}>{t('shell.drafts')}</NavLink></li>
    </ul>
  )
}

export function InboxNav({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const [params] = useSearchParams()
  const { pathname } = useLocation()
  const unread = useUnread(workspaceId)
  const onInbox = pathname.replace(/\/$/, '').endsWith('/inbox')
  const current = onInbox ? parseInboxLocation(params).view : null
  const count = unread.capped ? '99+' : String(unread.count)
  const views = [
    ['inbox', 'inbox.view.inbox'],
    ['archived', 'inbox.view.archived'],
  ] as const
  return (
    <>
    <ul>
      {views.map(([id, label]) => (
        <li key={id}>
          <Link className={current === id ? 'tree-link active' : 'tree-link'} aria-current={current === id ? 'page' : undefined} to={`/w/${workspaceId}/inbox${inboxSearch({ view: id, types: [], unread: false })}`}>
            {t(label)}
            {id === 'inbox' && unread.count > 0 ? (
              <b className="nav-count">
                <span aria-hidden="true">{count}</span>
                <span className="visually-hidden">{t('inbox.unreadBadge', { count })}</span>
              </b>
            ) : null}
          </Link>
        </li>
      ))}
    </ul>
    <section className="tree-block">
      <h3>{t('shell.mySpace')}</h3>
      <ul>
        <li><NavLink className="tree-link" to={`/w/${workspaceId}/my-work`}>{t('shell.projects.tasks')}</NavLink></li>
        <li><NavLink className="tree-link" to={`/w/${workspaceId}/saved`}>{t('shell.saved')}</NavLink></li>
        <li><NavLink className="tree-link" to={`/w/${workspaceId}/drafts`}>{t('shell.drafts')}</NavLink></li>
      </ul>
    </section>
    </>
  )
}


export function DocsNav({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const selected = params.get('doc')
  return (
    <DocTree
      workspaceId={workspaceId}
      sidebar={{ fold: 'docs', title: t('nav.docs'), homeCurrent: !selected && params.get('draft') !== '1' }}
      selectedId={selected === 'new' ? null : selected}
      onSelect={(id, options) => {
        const next = new URLSearchParams(params)
        next.delete('draft')
        next.delete('parent')
        if (id) next.set('doc', id)
        else next.delete('doc')
        if (id && options?.edit) next.set('edit', '1')
        else next.delete('edit')
        setParams(next)
      }}
      onDraft={(parentId) => {
        const next = new URLSearchParams(params)
        next.delete('doc')
        next.delete('edit')
        next.set('draft', '1')
        if (parentId) next.set('parent', parentId)
        else next.delete('parent')
        setParams(next)
      }}
    />
  )
}

export function SearchNav({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const location = useLocation()
  const tab = params.get('tab') ?? 'all'
  // Changing the kind keeps what narrows the search: the text, the Project state and the archived choice.
  const tabLink = (id: string, from: URLSearchParams) => {
    return `/w/${workspaceId}/search?${searchWithKind(from, id)}`
  }
  return (
    <section className="tree-block">
      <h3>{t('shell.search.filters')}</h3>
      <ul>
        {SEARCH_TABS.map((id) => (
          <li key={id}>
            {/* Every tab shares one path, so a NavLink would mark all of them current; the tab parameter decides.
                A plain click reads the address as it is at that moment: the field may have just committed what was typed in it. */}
            <Link
              className={tab === id ? 'tree-link active' : 'tree-link'}
              aria-current={tab === id ? 'page' : undefined}
              to={tabLink(id, params)}
              onClick={(event) => {
                if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                event.preventDefault()
                // The browser's address is the one that is current; another kind of router (a test's memory router) has only its own.
                const latest = window.location.pathname === location.pathname ? new URLSearchParams(window.location.search) : params
                void navigate(tabLink(id, latest))
              }}
            >
              {t(`search2.tab.${id}`)}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}
