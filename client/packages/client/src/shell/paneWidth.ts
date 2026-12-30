import { OVERLAY_MAX_WIDTH, STACKED_MAX_WIDTH } from '../design/layout'

export const RAIL_WIDTH = 76
/**
 * The rail as it is drawn (`--rail` of tokens.css): 76px, or 6.9 times its label font (0.68rem) once the text is larger.
 * For the room the other panes get. Whether the sidebar folds still counts {@link RAIL_WIDTH}, so a larger text alone folds
 * nothing (PFI-352).
 */
export function railWidth(): number {
  return Math.max(RAIL_WIDTH, rootSize() * 0.68 * 6.9)
}
/** The size of `rem` in px now: 16 unless the browser or the display setting says otherwise. */
function rootSize(): number {
  return (typeof document === 'undefined' ? NaN : parseFloat(getComputedStyle(document.documentElement).fontSize)) || 16
}
export const DETAIL_WIDTH = 320
/** The stylesheet breakpoints where the shell stacks (thread overlays the chat) and where the Ticket panel overlays the page. */
export { OVERLAY_MAX_WIDTH, STACKED_MAX_WIDTH }
/**
 * Beside a thread the main chat column keeps at least this much (the stylesheet's `minmax(640px, 1fr)`). A thread too wide
 * for that scrolls the conversation sideways instead of squeezing the main column.
 */
export const MAIN_MIN = 640
/**
 * Part of the work area that stays in view beside a side pane at its widest (thread, Ticket panel, context nav).
 * With the thread that is the visible part of the 640px main column; the rest is reached by scrolling sideways.
 */
export const MAIN_VISIBLE_MIN = 320
/**
 * The chat (or board) column keeps this much before the context nav is put away.
 * When a thread or ticket panel is open and the main column would fall under 720,
 * the nav collapses first and the rail stays.
 */
export const CHAT_COMFORT = 720

/** The strip the collapsed nav's "Show sidebar" tab keeps beside the rail, at the default text size. */
export const NAV_EDGE_WIDTH = 24
/** The strip as it is drawn (`--nav-edge` of the collapsed shell): it follows a larger text size as the tab's words do. */
export function navEdgeWidth(): number {
  return Math.max(1, rootSize() / 16) * NAV_EDGE_WIDTH
}
/** What the context nav takes from the work area: its width, or the tab's strip while a side pane has put it away. */
export function navTrackWidth(navWidth: number, collapsed: boolean): number {
  return collapsed ? navEdgeWidth() : navWidth
}

export const NAV_MIN = 160
export const NAV_DEFAULT = 248
export const NAV_WIDTH_KEY = 'penfii.contextNavWidth'

/**
 * Smallest width that still shows a detail panel's close control.
 * The control is the 28px icon button, the header pads 16px (`--space-4`) on each side,
 * and the panel edge is 1px. Narrower than this, the panel closes instead of hiding the control.
 */
export const CLOSE_BUTTON_PX = 28
export const PANE_HEADER_PAD_PX = 16
export const PANE_BORDER_PX = 1
const CLOSE_FLOOR = CLOSE_BUTTON_PX + PANE_HEADER_PAD_PX * 2 + PANE_BORDER_PX

export const THREAD_MIN = CLOSE_FLOOR
export const THREAD_DEFAULT = 420
export const THREAD_WIDTH_KEY = 'penfii.threadWidth'
/** Narrowest the thread is shown: its header, messages, composer (Bold, emoji, attach, Send) and handle still fit. */
export const THREAD_FIT_MIN = 280

/** The Ticket panels (create and detail) resize exactly like the thread: same smallest width, same room rule. @alias */
export const TICKET_MIN = THREAD_MIN
export const TICKET_DEFAULT = 480
export const TICKET_WIDTH_KEY = 'penfii.ticketPanelWidth'

/**
 * One sample of a horizontal drag. `delta` is already signed for the handle's edge.
 * Crossing below `floor` closes the pane; the width from before the gesture is kept.
 */
export function dragSample(start: number, delta: number, floor: number, max: number): { width: number; close: boolean } {
  const raw = start + delta
  if (raw < floor) return { width: start, close: true }
  return { width: clampWidth(raw, floor, max), close: false }
}

const DOUBLE_CLICK_MS = 500

/**
 * True when a press on a resize handle follows the previous one within half a second (it restores the default width).
 * `previous` is NEGATIVE_INFINITY before the first press; event time stamps count from page load, so 0 would not do.
 */
export function isSecondPress(previous: number, now: number): boolean {
  const gap = now - previous
  return gap > 0 && gap < DOUBLE_CLICK_MS
}

/**
 * Width of a thread while the person has not set one (PFI-280): half of the conversation area (the window without the rail,
 * the sidebar and a Ticket panel), but the main column keeps {@link MAIN_MIN} and the thread never goes under
 * {@link THREAD_FIT_MIN}. Where the two do not fit, the stylesheet narrows the main column instead of scrolling.
 */
export function defaultThreadWidth(viewport: number, navWidth: number, detailWidth: number): number {
  const area = viewport - railWidth() - navWidth - detailWidth
  return Math.max(THREAD_FIT_MIN, Math.min(Math.floor(area / 2), area - MAIN_MIN))
}

/**
 * What an open thread counts for when the shell decides whether the sidebar steps aside: the width the person set, or,
 * while they have set none, at most {@link THREAD_DEFAULT}, so a wide default never folds the sidebar by itself.
 */
export function countedThreadWidth(width: number, unset: boolean): number {
  return unset ? Math.min(width, THREAD_DEFAULT) : Math.max(THREAD_FIT_MIN, width)
}

/** The stored thread width as {@link countedThreadWidth} counts it. */
export function storedThreadWidth(): number {
  const stored = readStoredWidth(THREAD_WIDTH_KEY, THREAD_DEFAULT, THREAD_MIN)
  return countedThreadWidth(stored, stored === THREAD_DEFAULT)
}

export function clampWidth(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (max < min) return Math.max(120, Math.round(max))
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function readStoredWidth(key: string, fallback: number, min: number): number {
  try {
    const parsed = Number(localStorage.getItem(key))
    if (!Number.isFinite(parsed) || parsed < min) return fallback
    return Math.round(parsed)
  } catch {
    return fallback
  }
}

/** Forgets the width under `key`, so the pane goes back to its default (and, for the thread, its fitted default). */
export function clearStoredWidth(key: string): void {
  try {
    localStorage.removeItem(key)
  } catch {
    // As in writeStoredWidth: the in-memory value still applies.
  }
}

export function writeStoredWidth(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(Math.round(value)))
  } catch {
    // Width is a local preference. The current layout still uses the in-memory value.
  }
}

/**
 * Width the Detail Panel takes from the shell's grid, by the `panel` search parameter: a Ticket panel its own width above
 * the overlay breakpoint (below it the panel floats over the page), any other panel {@link DETAIL_WIDTH}, none 0.
 */
export function detailColumnWidth(viewport: number, panel: string | null, ticketWidth: number): number {
  if (!panel) return 0
  if (panel.startsWith('ticket')) return viewport > OVERLAY_MAX_WIDTH ? ticketWidth : 0
  return DETAIL_WIDTH
}

export function maxContextNav(viewport: number, threadWidth: number, detailWidth: number): number {
  return viewport - railWidth() - MAIN_VISIBLE_MIN - threadWidth - detailWidth
}

/**
 * Widest the context nav is shown, for the room the window leaves. On a narrow desktop (961–1180px) where the grid holds
 * only the rail, the nav and the page (no thread, no side panel column), the page keeps {@link MAIN_MIN}: a wide stored
 * nav is shown narrower (never under {@link NAV_MIN}) instead of squeezing the page. With another column in the grid the
 * existing room rule applies and `shouldCollapseNav` decides whether the nav steps aside. This only limits what is shown;
 * the stored preference is kept and comes back when the window is wide enough again.
 */
export function navRoom(viewport: number, threadWidth: number, detailWidth: number): number {
  const room = maxContextNav(viewport, threadWidth, detailWidth)
  if (viewport <= STACKED_MAX_WIDTH || viewport > OVERLAY_MAX_WIDTH || threadWidth > 0 || detailWidth > 0) return room
  return Math.max(NAV_MIN, Math.min(room, viewport - railWidth() - MAIN_MIN))
}

/** The thread may grow until only {@link MAIN_VISIBLE_MIN} of the work area beside it is left in view. */
export function maxThreadWidth(viewport: number, navWidth: number, detailWidth: number): number {
  return viewport - railWidth() - navWidth - MAIN_VISIBLE_MIN - detailWidth
}

/**
 * Room for a Ticket panel, by the thread's rule: everything the rail, the sidebar and the part of the
 * work area kept in view (`MAIN_VISIBLE_MIN`) leave. The Board scrolls sideways inside that column instead of squeezing
 * its columns. Below the overlay breakpoint the panel floats above the page, so only the rail stays.
 */
export function maxTicketWidth(viewport: number, navWidth: number): number {
  if (viewport <= STACKED_MAX_WIDTH) return viewport
  if (viewport <= OVERLAY_MAX_WIDTH) return viewport - railWidth()
  return viewport - railWidth() - navWidth - MAIN_VISIBLE_MIN
}

/** True when keeping the nav beside an open side pane would leave the main column under {@link CHAT_COMFORT}. */
export function shouldCollapseNav(viewport: number, navWidth: number, sideWidth: number): boolean {
  if (viewport <= STACKED_MAX_WIDTH || sideWidth <= 0) return false
  return viewport - RAIL_WIDTH - navWidth - sideWidth < CHAT_COMFORT
}

export function paneRoom(kind: 'nav' | 'thread', viewport: number, otherWidth: number, detailWidth: number): number {
  if (viewport <= STACKED_MAX_WIDTH) return viewport
  return kind === 'nav'
    ? navRoom(viewport, otherWidth, detailWidth)
    : maxThreadWidth(viewport, otherWidth, detailWidth)
}
