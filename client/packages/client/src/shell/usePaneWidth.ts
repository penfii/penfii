import { useCallback, useEffect, useLayoutEffect, useSyncExternalStore } from 'react'
import {
  TICKET_DEFAULT,
  TICKET_MIN,
  TICKET_WIDTH_KEY,
  NAV_DEFAULT,
  NAV_MIN,
  NAV_WIDTH_KEY,
  THREAD_DEFAULT,
  THREAD_MIN,
  THREAD_WIDTH_KEY,
  THREAD_FIT_MIN,
  STACKED_MAX_WIDTH,
  detailColumnWidth,
  countedThreadWidth,
  defaultThreadWidth,
  maxContextNav,
  maxTicketWidth,
  navTrackWidth,
  paneRoom,
  readStoredWidth,
  shouldCollapseNav,
  storedThreadWidth,
} from './paneWidth'
import { useResizableWidth } from './useResizableWidth'

type PaneKind = 'nav' | 'thread' | 'ticket'

const PANES = {
  nav: { key: NAV_WIDTH_KEY, min: NAV_MIN, fallback: NAV_DEFAULT },
  thread: { key: THREAD_WIDTH_KEY, min: THREAD_MIN, fallback: THREAD_DEFAULT },
  ticket: { key: TICKET_WIDTH_KEY, min: TICKET_MIN, fallback: TICKET_DEFAULT },
} as const

/**
 * The shown width of the thread and of the Ticket panel, for the panes beside them: the shell decides whether the context nav
 * steps aside from the thread, and the thread's room depends on the Ticket panel. Both have to follow a width while it is
 * dragged, not only the value stored when the drag ends.
 */
type LiveKind = 'nav' | 'thread' | 'ticket'
const liveWidths: Record<LiveKind, number | null> = { nav: null, thread: null, ticket: null }
const liveListeners = new Set<() => void>()
function publishWidth(kind: LiveKind, width: number | null) {
  if (liveWidths[kind] === width) return
  liveWidths[kind] = width
  liveListeners.forEach((listener) => listener())
}
function subscribeWidths(listener: () => void) {
  liveListeners.add(listener)
  return () => {
    liveListeners.delete(listener)
  }
}
/** The width a mounted thread or Ticket pane shows, or null when none is mounted (or `kind` is null: nothing is followed). */
export function useLiveWidth(kind: LiveKind | null): number | null {
  return useSyncExternalStore(subscribeWidths, () => (kind ? liveWidths[kind] : null), () => null)
}

/**
 * Width of one of the shell's resizable panes, a thin caller of {@link useResizableWidth} (responsive contract §7.4) with
 * the shell's own rules: the wanted width is kept (and remembered under the pane's older key) as dragged; the shown width is
 * that wish clamped to the room the window leaves beside the other panes, so shrinking and growing the window restores it.
 * A second press on the handle within half a second restores the pane's default width (and forgets the stored one).
 * Until the person sets a width, the thread takes its computed default (`defaultThreadWidth`), and it is never shown under
 * THREAD_FIT_MIN.
 * Thread and Ticket panes close when the drag passes the close-button floor, without storing that width; the nav stops there.
 * `panel` is the open Detail Panel (the `panel` search parameter); a Ticket panel takes `ticketWidth`, or the width the
 * Ticket pane shows (its stored width when none is mounted).
 */
export function usePaneWidth(
  kind: PaneKind,
  options: { threadOpen: boolean; panel: string | null; ticketWidth?: number; onTooNarrow?: () => void; onUserResize?: (width: number) => void },
) {
  const { key, min, fallback } = PANES[kind]
  const { panel, threadOpen, onTooNarrow } = options
  // Only the thread follows the Ticket panel; the other panes would re-render on every change for nothing.
  const liveTicket = useLiveWidth(kind === 'thread' ? 'ticket' : null)
  // The thread's default is half of what the sidebar leaves, so it follows the sidebar while that is resized.
  const liveNav = useLiveWidth(kind === 'thread' ? 'nav' : null)
  const ticketWidth = options.ticketWidth ?? liveTicket ?? readStoredWidth(TICKET_WIDTH_KEY, TICKET_DEFAULT, TICKET_MIN)

  const room = useCallback((value: number) => {
    const viewport = window.innerWidth
    const detail = detailColumnWidth(viewport, panel, ticketWidth)
    const storedNav = readStoredWidth(NAV_WIDTH_KEY, NAV_DEFAULT, NAV_MIN)
    if (kind === 'ticket') return maxTicketWidth(viewport, navTrackWidth(storedNav, shouldCollapseNav(viewport, storedNav, value)))
    if (kind === 'nav') {
      const thread = threadOpen ? storedThreadWidth() : 0
      // A nav that a side pane puts away opens over the page, so only the window limits it.
      return shouldCollapseNav(viewport, value, thread + detail) ? maxContextNav(viewport, 0, 0) : paneRoom('nav', viewport, thread, detail)
    }
    return paneRoom('thread', viewport, navTrackWidth(storedNav, shouldCollapseNav(viewport, storedNav, value + detail)), detail)
  }, [kind, panel, ticketWidth, threadOpen])
  const fitDefault = useCallback((value: number) => {
    const viewport = window.innerWidth
    // The thread lies over the chat there, at its usual width.
    if (viewport <= STACKED_MAX_WIDTH) return value
    const storedNav = liveNav ?? readStoredWidth(NAV_WIDTH_KEY, NAV_DEFAULT, NAV_MIN)
    const detail = detailColumnWidth(viewport, panel, ticketWidth)
    const nav = navTrackWidth(storedNav, shouldCollapseNav(viewport, storedNav, value + detail))
    return defaultThreadWidth(viewport, nav, detail)
  }, [panel, ticketWidth, liveNav])

  const pane = useResizableWidth({
    name: kind,
    storageKey: key,
    min,
    max: Number.POSITIVE_INFINITY,
    fallback,
    room,
    narrowerThanMin: true,
    fitDefault: kind === 'thread' ? fitDefault : undefined,
    showMin: kind === 'thread' ? THREAD_FIT_MIN : undefined,
    // Thread and Ticket panes close past the floor even when nobody is told; the nav stops at its narrowest.
    onClose: kind === 'nav' ? undefined : () => onTooNarrow?.(),
    onUserResize: options.onUserResize,
  })
  const { width, unset } = pane

  useLayoutEffect(() => {
    publishWidth(kind, kind === 'thread' ? countedThreadWidth(width, unset) : width)
  }, [kind, width, unset])
  useEffect(() => () => publishWidth(kind, null), [kind])

  return { width, min: pane.min, max: pane.max, beginDrag: pane.beginDrag, nudge: pane.nudge, unset }
}
