import { findOpenerAgain, markOpener, type OpenerMark } from './openerAgain'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import type { Space } from '@penfii/contracts'
import { queryKeys } from '../data/queryKeys'
import type { Ticket } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { useI18n } from '../i18n/I18nProvider'
import { focusIsLost, focusMainRegion } from '../design/focusMain'
import { notify } from '../design/notices'
import type { PaneControls } from './ResizeHandle'
import { ChooseProjectPanel } from '../modules/work/ChooseProjectPanel'
import { announceTicket } from '../modules/work/fromChat'
import { useLeaveOverlay } from './overlayTrail'
import { RenderBoundary, RenderFailure } from '../ui/RenderBoundary'
import { CREATE_KEYS, chatSourceFromParams, createContextFromParams, docSourceFromParams, isCreatePanel, ticketIdFromPanel } from '../modules/work/panelParam'
import { withTexts } from '../i18n/withTexts'
import { noAnswer } from '../ui/lostAnswer'

// The Ticket panels and everything they pull in (sections, dialogs, the editor) load when a panel is opened, not with the shell.
const loadTicketPanel = withTexts(() => import('../modules/work/TicketPanel'), 'TicketPanel')
const loadCreateTicketPanel = withTexts(() => import('../modules/work/CreateTicketPanel'), 'CreateTicketPanel')
const TicketPanel = lazy(async () => ({ default: (await loadTicketPanel()).TicketPanel }))
const CreateTicketPanel = lazy(async () => ({ default: (await loadCreateTicketPanel()).CreateTicketPanel }))

function PanelLoading() {
  const { t } = useI18n()
  return <aside className="detail-panel" aria-busy="true" aria-label={t('shell.detail.task')}><p className="tree-empty" role="status">{t('loading')}</p></aside>
}

/** A panel that cannot be drawn keeps its frame and its close button; another panel tries again. */
function PanelBoundary({ panel, onClose, children }: { panel: string; onClose: () => void; children: ReactNode }) {
  const { t } = useI18n()
  const failed = (
    <aside className="detail-panel" aria-label={t('shell.detail.task')}>
      <div className="detail-head">
        <h2>{t('shell.detail.task')}</h2>
        <button type="button" className="btn btn-ghost" onClick={onClose}>{t('close')}</button>
      </div>
      <RenderFailure />
    </aside>
  )
  return <RenderBoundary resetKey={panel} fallback={failed}><Suspense fallback={<PanelLoading />}>{children}</Suspense></RenderBoundary>
}

/** Thrown before a notice that the person may not post (they are not in the channel). */
class NotInChannel extends Error {}

export function DetailPanel({ ticketPane, bindClose }: { ticketPane?: PaneControls; bindClose?: (close: () => void) => void }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const leaveTo = useLeaveOverlay()
  const queryClient = useQueryClient()
  const { workspaceId = '' } = useParams()
  // Close by going to the same page with these query keys; on a phone this steps back when it can (see overlayTrail).
  const leaveWith = (next: URLSearchParams) => leaveTo(location.pathname + (next.toString() ? `?${next.toString()}` : ''))
  const panel = params.get('panel')
  const closeRef = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    bindClose?.(() => closeRef.current())
    return () => bindClose?.(() => {})
  }, [bindClose])
  // A closed panel takes its focused control with it. The control that opened it (a card, a row, a link) gets the focus
  // back if it is still there (KB-PANEL); a view that knows the panel's entry (timeline, calendar) may give it back itself;
  // otherwise focus goes to the page's work region, not to the start of the document.
  const wasOpen = useRef(Boolean(panel))
  const opener = useRef<HTMLElement | null>(null)
  // What the opener looks like, for the case that a live update replaces it while the panel is open.
  const openerMark = useRef<OpenerMark | null>(null)
  // Recorded once per opening, while the opener still has the focus: moving to another ticket inside the panel keeps it.
  const recorded = useRef(false)
  // The last control outside the panel that had the focus.
  const lastOutside = useRef<Element | null>(null)
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && !event.target.closest('.detail-panel')) lastOutside.current = event.target
    }
    document.addEventListener('focusin', onFocusIn, true)
    return () => document.removeEventListener('focusin', onFocusIn, true)
  }, [])
  useLayoutEffect(() => {
    if (!panel) {
      recorded.current = false
      return
    }
    if (recorded.current) return
    recorded.current = true
    const active = document.activeElement
    // A form that was already loaded takes the focus while it mounts, before this effect (a child's effects run first): then the
    // control that had the focus is the last one outside the panel.
    const inPanel = active instanceof HTMLElement && Boolean(active.closest('.detail-panel'))
    const outside = inPanel ? lastOutside.current : active
    opener.current = outside instanceof HTMLElement && outside !== document.body && !outside.closest('.detail-panel') ? outside : null
    openerMark.current = opener.current ? markOpener(opener.current) : null
  }, [panel])
  useEffect(() => {
    const closed = wasOpen.current && !panel
    wasOpen.current = Boolean(panel)
    if (!closed) return
    const mark = openerMark.current
    const original = opener.current
    opener.current = null
    openerMark.current = null
    const timer = setTimeout(() => {
      if (!focusIsLost()) return
      const back = original?.isConnected ? original : mark ? findOpenerAgain(mark) : null
      if (back?.isConnected) {
        // The page behind keeps its scroll while the panel is open and after it closes (WebKit moved a scrolled reading area by about
        // 50 px when the focus came back to it); only an opener that is out of the window is scrolled to.
        back.focus({ preventScroll: true })
        const box = back.getBoundingClientRect()
        if (box.bottom < 0 || box.top > window.innerHeight) back.scrollIntoView({ block: 'nearest' })
      } else focusMainRegion()
    })
    return () => clearTimeout(timer)
  }, [panel])
  if (!panel) {
    closeRef.current = () => {}
    return null
  }
  function close() {
    const next = new URLSearchParams(params)
    next.delete('panel')
    leaveWith(next)
  }

  const createContext = isCreatePanel(panel) ? createContextFromParams(params) : null
  if (createContext) {
    // Back to the parent Ticket when Create was opened from it, otherwise back to the page.
    const leave = () => {
      const next = new URLSearchParams(params)
      for (const key of CREATE_KEYS) next.delete(key)
      if (createContext.parentId) next.set('panel', panelOpen('ticket', createContext.parentId))
      else next.delete('panel')
      leaveWith(next)
    }
    const { source } = createContext
    // The panel the URL asks for when `ticketId` is opened from where the person is now (a notice can be pressed long after).
    const ticketHref = (ticketId: string) => {
      const next = new URLSearchParams(window.location.search)
      for (const key of CREATE_KEYS) next.delete(key)
      next.set('panel', panelOpen('ticket', ticketId))
      return `${window.location.pathname}?${next.toString()}`
    }
    // The new Ticket in place of the form: replaced, so Back does not step into the finished form again.
    const openMade = (ticket: Ticket) => {
      const next = new URLSearchParams(params)
      for (const key of CREATE_KEYS) next.delete(key)
      next.set('panel', panelOpen('ticket', ticket.id))
      setParams(next, { replace: true })
    }
    const announceCreated = (ticket: Ticket, label: string) =>
      notify({ message: t('work.create.created', { key: ticket.key }), action: { label, run: () => void navigate(ticketHref(ticket.id)) } })
    const created = source
      ? async (ticket: Ticket) => {
          const postNotice = () => announceTicket(source, ticket, t('work.create.announced'))
          const showNoticeFailure = (cause: unknown) => notify({
            kind: 'error',
            message: t(noAnswer(cause) ? 'lost.done' : 'work.create.announcementFailed'),
            action: {
              label: t('work.create.retryAnnouncement'),
              run: () => {
                void postNotice().then(
                  () => notify({ message: t('work.create.announcementSent') }),
                  showNoticeFailure,
                )
              },
            },
          })
          // The Ticket exists either way; when the thread cannot be told, the Ticket is shown instead.
          // A channel the person has not joined cannot be written to: it is said at once, with no write that is refused.
          const notJoined = queryClient.getQueryData<Space>(queryKeys.space(workspaceId))?.channels.some((channel) => channel.conversationId === source.conversationId && channel.joined === false)
          try {
            if (notJoined) throw new NotInChannel()
            await postNotice()
            // Show the result: the thread now holds the message that links to the Ticket.
            const next = new URLSearchParams(params)
            for (const key of CREATE_KEYS) next.delete(key)
            next.delete('panel')
            const base = location.pathname.replace(/\/t\/[^/]+$/, '')
            const search = next.toString()
            void navigate(`${base}/t/${source.threadRootId}${search ? `?${search}` : ''}`)
            // The conversation keeps its place; the new Ticket is one press away.
            announceCreated(ticket, t('work.create.openWork'))
          } catch (error) {
            openMade(ticket)
            // A person who is not in the channel may not write to its thread: that is a rule, not a failure, and a retry would be refused again.
            if (error instanceof NotInChannel || (isApiError(error) && (error.status === 403 || error.status === 404))) notify({ message: t('work.create.noThreadNotice', { key: ticket.key }), sticky: true })
            else showNoticeFailure(error)
          }
        }
      : (ticket: Ticket) => {
          if (createContext.docSource) {
            // Made from a Doc: the person stays on the page they were reading, with the new Ticket one press away.
            leave()
            announceCreated(ticket, t('work.create.openWork'))
          } else if (createContext.parentId) {
            // Back to the parent Ticket, with the new one a press away.
            leave()
            announceCreated(ticket, t('work.create.open'))
          } else {
            // From a Project screen the new Ticket opens at once.
            openMade(ticket)
          }
        }
    closeRef.current = leave
    return <PanelBoundary panel={panel} onClose={leave}><CreateTicketPanel context={createContext} onClose={leave} onCreated={(ticket) => void created(ticket)} onOpenTicket={openMade} pane={ticketPane} /></PanelBoundary>
  }
  const pendingSource = isCreatePanel(panel) ? (chatSourceFromParams(params) ?? docSourceFromParams(params)) : undefined
  if (pendingSource) {
    const leave = () => {
      const next = new URLSearchParams(params)
      for (const key of CREATE_KEYS) next.delete(key)
      next.delete('panel')
      leaveWith(next)
    }
    closeRef.current = leave
    return (
      <ChooseProjectPanel
        pane={ticketPane}
        onClose={leave}
        onChoose={(projectId) => {
          const next = new URLSearchParams(params)
          next.set('newProject', projectId)
          setParams(next)
        }}
      />
    )
  }
  const ticketId = ticketIdFromPanel(panel)
  if (ticketId) {
    closeRef.current = close
    return (
      <PanelBoundary panel={panel} onClose={close}>
      <TicketPanel
        ticketId={ticketId}
        onClose={close}
        pane={ticketPane}
        onOpenTicket={(next) => {
          const nextParams = new URLSearchParams(params)
          nextParams.set('panel', panelOpen('ticket', next))
          setParams(nextParams)
        }}
      />
      </PanelBoundary>
    )
  }

  // Nothing else opens here: a panel kind this build does not know.
  closeRef.current = close
  return (
    <aside className="detail-panel" aria-label={t('shell.detail.task')}>
      <div className="detail-head">
        <h2>{t('shell.detail.task')}</h2>
        <button type="button" className="btn btn-ghost" onClick={close}>{t('close')}</button>
      </div>
      <p className="tree-empty">{t('shell.detail.missing')}</p>
    </aside>
  )
}

export function panelOpen(kind: string, id: string): string {
  return `${kind}:${id}`
}
