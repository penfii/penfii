import { ConnectionPill } from '../ui/ConnectionPill'
import { OPEN_PALETTE_EVENT } from '../modules/attention/paletteTrigger'
import { IconQuickOpen } from './icons'
import { useEffect, useRef, useState } from 'react'
import { NavLink, useLocation, Link } from 'react-router'
import { useNavMark } from '../app/screenLoads'
import { Avatar, Button } from '../design/ui'
import { useFloatingPanel, useOutsideDismiss } from '../design/useFloatingPanel'
import type { FloatingOptions } from '../design/floatingPosition'
import { isFullScreenAddress } from './fullScreen'
import { useI18n } from '../i18n/I18nProvider'
import { LogoutButton, useSession } from '../modules/identity'
import { ContextSidebar } from './ContextSidebar'
import { useDisplay } from '../design/display'
import { STACKED_MAX_WIDTH, detailColumnWidth, shouldCollapseNav, storedThreadWidth } from './paneWidth'
import { useLiveWidth, usePaneWidth } from './usePaneWidth'
import { useCreate, type CreateKind } from './create'
import { HostSlot, type ShellSlots } from './stableSlots'
import type { PaneControls } from './ResizeHandle'
import { useUnread } from '../modules/attention/useUnread'
import { useOpenSettings } from './settings/useOpenSettings'
import { NAV_AREAS, activeArea } from './navAreas'
import { HelpDialog, StatusDialog, WorkspaceCreate, useActiveWorkspace, useSnooze } from './account'

/**
 * App Shell은 Global Nav, Context Sidebar, Main, 선택 시 열리는 Detail Panel이다.
 * 이전 상단 바와 항상 같은 작업공간 트리는 이 구조와 맞지 않아 화면에서 뺐다.
 * 작업공간 전환은 Global Nav 위쪽 표시에 남긴다. 채팅 대화와 검색은 기존 API를 그대로 연다.
 * 프로젝트 보드의 Task는 아직 서버 모델이 없어 화면용 데이터로 둔다.
 */
export type ShellSection = 'home' | 'inbox' | 'chat' | 'projects' | 'docs' | 'teams' | 'search' | 'settings' | 'account'

/**
 * The desktop frame: rail, Context Sidebar and the places for the page and the Detail Panel. What goes in those
 * places is owned by `ResponsiveShell`, so it stays mounted when the window is resized into the phone layout.
 */
export function WorkspaceShell({
  section,
  workspaceId,
  slots,
  ticketPane,
}: {
  section: ShellSection
  workspaceId: string
  slots: ShellSlots
  ticketPane: PaneControls
}) {
  const { t } = useI18n()
  const session = useSession()
  const location = useLocation()
  const panel = new URLSearchParams(location.search).get('panel')
  const full = isFullScreenAddress(location.pathname, location.search)
  const ticketOpen = Boolean(panel?.startsWith('ticket'))
  const threadOpen = location.pathname.includes('/t/')
  const navPane = usePaneWidth('nav', {
    threadOpen,
    panel,
    ticketWidth: ticketPane.width,
  })
  // The panes' room depends on the rail's width, which follows the interface text size.
  useDisplay()
  const [viewport, setViewport] = useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth))
  const [navRevealed, setNavRevealed] = useState(false)
  useEffect(() => {
    const apply = () => setViewport(window.innerWidth)
    window.addEventListener('resize', apply)
    return () => window.removeEventListener('resize', apply)
  }, [])
  const liveThread = useLiveWidth('thread')
  const threadColumn = threadOpen ? liveThread ?? storedThreadWidth() : 0
  const sideWidth = threadColumn + detailColumnWidth(viewport, panel, ticketPane.width)
  const navCollapsed = shouldCollapseNav(viewport, navPane.width, sideWidth)
  useEffect(() => { if (!navCollapsed) setNavRevealed(false) }, [navCollapsed])
  const unread = useUnread(workspaceId)
  const { workspaces, workspace } = useActiveWorkspace(workspaceId)

  const current = activeArea(section, location.pathname)
  const { marked, ask } = useNavMark(current)
  // Settings sits at the foot of the rail; the other areas are its links.
  const rail = NAV_AREAS.filter((item) => item.id !== 'settings').map(({ id, path, label, Icon }) => ({
    id,
    href: `/w/${workspaceId}${path}`,
    label: t(label),
    icon: <Icon />,
    active: marked === id,
  }))

  return (
    <>
      <div
        className={[
          'product-shell',
          panel ? 'has-detail' : '',
          panel?.startsWith('ticket') ? 'detail-ticket' : '',
          navCollapsed ? 'nav-collapsed' : '',
          navCollapsed && navRevealed ? 'nav-revealed' : '',
          full ? 'is-full' : '',
        ].filter(Boolean).join(' ')}
        style={{
          ['--nav-width' as string]: full ? '0px' : `${String(navPane.width)}px`,
          ...(ticketOpen ? { ['--ticket-width' as string]: `${String(ticketPane.width)}px` } : {}),
        }}
      >
        <nav className="rail" aria-label={t('nav.workspace')}>
          <WorkspaceMark name={workspace?.name ?? t('loading')} workspaceId={workspaceId} workspaces={workspaces.data ?? []} />
          {rail.map((item) => (
            <Link key={item.id} to={item.href} onClick={(event) => ask(item.id, event)} className={item.active ? 'rail-link active' : 'rail-link'} aria-current={item.active ? 'page' : undefined}>
              {item.icon}
              {item.label}
              {item.id === 'inbox' && unread.count > 0 ? (
                <span className="rail-badge" role="status" aria-label={t('inbox.unreadBadge', { count: unread.capped ? '99+' : String(unread.count) })}>{unread.capped ? '99+' : unread.count}</span>
              ) : null}
            </Link>
          ))}
          <button type="button" className="rail-link rail-quick" aria-label={t('palette.buttonLabel')} title={t('palette.buttonLabel')} onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}>
            <IconQuickOpen />
            {t('palette.button')}
          </button>
          <div className="rail-spacer" />
          <ConnectionPill />
          <UserMenu
            workspaceId={workspaceId}
            name={session.data?.displayName ?? ''}
            email={session.data?.email ?? ''}
            userId={session.data?.id}
            hasAvatar={session.data?.hasAvatar}
            avatarRevision={session.data?.avatarRevision}
            statusEmoji={session.data?.statusEmoji ?? ''}
            statusText={session.data?.statusText ?? ''}
            statusClearAt={session.data?.statusClearAt ?? ''}
            jobTitle={session.data?.jobTitle ?? ''}
            timeZone={session.data?.timeZone ?? ''}
            workspaces={workspaces.data ?? []}
          />
        </nav>
        <ContextSidebar
          workspaceId={workspaceId}
          section={current}
          navWidth={navPane.width}
          navMin={navPane.min}
          navMax={navPane.max}
          onResizePointerDown={(event) => navPane.beginDrag(event, 1)}
        />
        {navCollapsed ? (
          <button type="button" className="nav-edge" aria-expanded={navRevealed} aria-controls="workspace-nav" onClick={() => setNavRevealed((open) => !open)}>
            {t('layout.showNav')}
          </button>
        ) : null}
        {navCollapsed && navRevealed ? <button type="button" className="nav-backdrop" aria-label={t('close')} onClick={() => setNavRevealed(false)} /> : null}
        <HostSlot host={slots.page} />
        <HostSlot host={slots.detail} />
      </div>
    </>
  )
}

/**
 * Where a rail menu opens. Beside the vertical rail it opens to the right of its button (the workspace switch lined up with
 * the button's top, the profile menu with its bottom). Where the shell stacks (the rail is a row at the top that scrolls
 * sideways) it opens below the button instead, inside the viewport, so every item can be reached.
 */
function railMenuPlacement(align: 'start' | 'end'): FloatingOptions {
  const stacked = window.matchMedia(`(max-width: ${String(STACKED_MAX_WIDTH)}px)`).matches
  return stacked ? { placement: 'block', align } : { placement: 'inline', align }
}

function WorkspaceMark({
  name,
  workspaceId,
  workspaces,
}: {
  name: string
  workspaceId: string
  workspaces: Array<{ id: string; name: string }>
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const { style } = useFloatingPanel(open, trigger, panel, () => railMenuPlacement('start'))
  useOutsideDismiss(open, (reason) => {
    setOpen(false)
    if (reason === 'escape') trigger.current?.focus()
  }, [ref])
  const initial = name.trim().slice(0, 1).toUpperCase() || 'O'
  return (
    <div className="popover rail-mark" ref={ref}>
      <button ref={trigger} type="button" className="brand-mark" aria-label={`${t('shell.switcher')}: ${name}`} title={name} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {initial}
      </button>
      {open ? (
        <div ref={panel} className="popover-panel" style={style}>
          {workspaces.map((item) => (
            <NavLink key={item.id} to={`/w/${item.id}`} aria-current={item.id === workspaceId ? 'page' : undefined} onClick={() => setOpen(false)}>
              {item.name}
              {item.id === workspaceId ? <span className="current-mark" aria-hidden="true">✓</span> : null}
            </NavLink>
          ))}
          <WorkspaceCreate />
        </div>
      ) : null}
    </div>
  )
}

function UserMenu({
  workspaceId,
  name,
  email,
  userId,
  hasAvatar,
  avatarRevision,
  statusEmoji,
  statusText,
  statusClearAt,
  jobTitle,
  timeZone,
  workspaces,
}: {
  workspaceId: string
  name: string
  email: string
  userId?: string
  hasAvatar?: boolean
  avatarRevision?: number
  statusEmoji: string
  statusText: string
  statusClearAt: string
  jobTitle: string
  timeZone: string
  workspaces: Array<{ id: string; name: string }>
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [help, setHelp] = useState(false)
  const [statusOpen, setStatusOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const { style, placed } = useFloatingPanel(open, trigger, panel, () => railMenuPlacement('end'))
  useOutsideDismiss(open, (reason) => {
    setOpen(false)
    if (reason === 'escape') trigger.current?.focus()
  }, [ref])
  const status = [statusEmoji, statusText].filter(Boolean).join(' ')
  const snooze = useSnooze()
  const openSettings = useOpenSettings(workspaceId)
  const menu = useRef<HTMLDivElement>(null)
  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])]
  // A menu (WAI-ARIA menu button): it opens on its first item, the arrow keys, Home and End move between items, Esc closes it
  // and gives focus back to the button, and Tab leaves it closed.
  const [openAt, setOpenAt] = useState<'first' | 'last'>('first')
  // The panel is hidden until it is placed; focus can move into it from then on.
  useEffect(() => {
    if (!open || !placed) return
    const list = items()
    ;(openAt === 'last' ? list.at(-1) : list[0])?.focus()
  }, [open, placed, openAt])
  const onMenuKey = (event: React.KeyboardEvent) => {
    const list = items()
    const at = list.indexOf(document.activeElement as HTMLElement)
    const go = (index: number) => {
      event.preventDefault()
      list[(index + list.length) % list.length]?.focus()
    }
    if (event.key === 'ArrowDown') go(at + 1)
    else if (event.key === 'ArrowUp') go(at < 0 ? list.length - 1 : at - 1)
    else if (event.key === 'Home') go(0)
    else if (event.key === 'End') go(list.length - 1)
    else if (event.key === 'Tab') setOpen(false)
  }
  return (
    <div className="popover" ref={ref}>
      <button ref={trigger} type="button" className="user-button" aria-label={name || t('account.title')} aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpenAt('first'); setOpen((current) => !current) }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          setOpenAt(event.key === 'ArrowUp' ? 'last' : 'first')
          setOpen(true)
        }}
      >
        <Avatar asIcon name={name || t('account.title')} userId={userId} hasAvatar={hasAvatar} revision={avatarRevision} initial />
      </button>
      {open ? (
        <div ref={panel} className="popover-panel" style={style}>
          <div className="menu-identity">
            <Avatar name={name || t('account.title')} userId={userId} hasAvatar={hasAvatar} revision={avatarRevision} initial />
            <span>
              <strong>{name}</strong>
              {email ? <small className="hint">{email}</small> : null}
              {status ? <small className="hint">{status}</small> : null}
            </span>
          </div>
          {/* The menu goes away with its items, so each gives the focus to the account button before it opens something: a closing dialog returns it there. */}
          <div ref={menu} role="menu" aria-label={name || t('account.title')} className="user-menu-items" onKeyDown={onMenuKey}>
            <button type="button" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); trigger.current?.focus(); setStatusOpen(true) }}>{t('menu.status')}</button>
            <button type="button" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); trigger.current?.focus(); openSettings('') }}>{t('menu.profile')}</button>
            <button type="button" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); trigger.current?.focus(); openSettings('/account') }}>{t('nav.settings')}</button>
            <button type="button" role="menuitem" tabIndex={-1} onClick={() => void snooze().then((saved) => saved && setOpen(false))}>{t('menu.dnd')}</button>
            {workspaces.length > 1 ? workspaces.map((item) => (
              <NavLink key={item.id} role="menuitem" tabIndex={-1} to={`/w/${item.id}`} onClick={() => setOpen(false)}>
                {t('menu.switch')}: {item.name}
              </NavLink>
            )) : null}
            <LogoutButton menuItem />
            <button type="button" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); trigger.current?.focus(); setHelp(true) }}>{t('help.open')}</button>
          </div>
        </div>
      ) : null}
      <StatusDialog
        open={statusOpen}
        onClose={() => setStatusOpen(false)}
        displayName={name}
        jobTitle={jobTitle}
        timeZone={timeZone}
        statusEmoji={statusEmoji}
        statusText={statusText}
        statusClearAt={statusClearAt}
      />
      <HelpDialog open={help} onClose={() => setHelp(false)} />
    </div>
  )
}

export function OpenCreate({ kind, label }: { kind: CreateKind; label: string }) {
  const open = useCreate()
  return <Button onClick={() => open(kind)}>{label}</Button>
}
