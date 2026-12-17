import { useCallback, useEffect, useState } from 'react'
import { NAV_WIDTH_KEY, THREAD_WIDTH_KEY, TICKET_WIDTH_KEY } from './paneWidth'

/**
 * The layout a person keeps in this browser (PFI-155): which sidebar sections are folded, and the widths of the sidebar, the thread and
 * the Ticket panel. All of it is stored under `penfii.*` keys, so the user-boundary purge (app/userBoundary.ts) clears the fold state when
 * a person signs out on purpose or another person signs in; the widths are device settings and stay. Nothing here is sent to the server.
 */

/** Folds of the global chat sections: the keys the chat sidebar has always used, kept so nobody's folded groups open again. */
const CHAT_FOLD_PREFIX = 'penfii.chat.fold.'
/** Folds of the other sections (Project documents and chat, global documents, archived channels). */
const NAV_FOLD_PREFIX = 'penfii.nav.fold.'

/** The fold key of a section of the global chat list; `id` already names the Workspace (`<workspaceId>:channels`), as it always has. */
export function chatFoldKey(id: string): string {
  return `${CHAT_FOLD_PREFIX}${id}`
}

/** The fold key of any other section: kept per Workspace, and shared by all Projects (a person who folds "Chat" folds it in each Project). */
export function navFoldKey(workspaceId: string, section: string): string {
  return `${NAV_FOLD_PREFIX}${workspaceId}:${section}`
}

const CHANGED = 'penfii:layout-prefs-changed'

function announce(): void {
  window.dispatchEvent(new Event(CHANGED))
}

/** Calls `fn` when the layout preferences were reset or restored in this tab. */
export function onLayoutPrefsChanged(fn: () => void): () => void {
  window.addEventListener(CHANGED, fn)
  return () => window.removeEventListener(CHANGED, fn)
}

/**
 * Whether the person folded this section. A section that was never folded, or a storage that cannot be read, is open, unless
 * the section starts folded (`startFolded`, for a group that is rarely wanted, like the archived channels): then it is folded
 * until the person opens it.
 */
export function readFolded(key: string, startFolded = false): boolean {
  try {
    const stored = localStorage.getItem(key)
    return stored === null ? startFolded : stored === '0'
  } catch {
    return startFolded
  }
}

function writeFolded(key: string, folded: boolean): void {
  try {
    localStorage.setItem(key, folded ? '0' : '1')
  } catch {
    // A fold is a local preference: the section still follows the in-memory state.
  }
}

/**
 * The fold state of one sidebar section, kept in this browser. `folded` is the person's own choice only: a section they never folded
 * is open whatever else happens (a current item, a search), and one they folded is not opened again by moving into it.
 */
export function useSectionFold(key: string, startFolded = false): [boolean, (folded: boolean) => void] {
  const [folded, setFolded] = useState(() => readFolded(key, startFolded))
  useEffect(() => {
    setFolded(readFolded(key, startFolded))
    return onLayoutPrefsChanged(() => setFolded(readFolded(key, startFolded)))
  }, [key, startFolded])
  const set = useCallback((next: boolean) => {
    writeFolded(key, next)
    setFolded(next)
  }, [key])
  return [folded, set]
}

function layoutKeys(): string[] {
  const keys: string[] = []
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (!key) continue
      if (key === NAV_WIDTH_KEY || key === THREAD_WIDTH_KEY || key === TICKET_WIDTH_KEY || key.startsWith(CHAT_FOLD_PREFIX) || key.startsWith(NAV_FOLD_PREFIX)) keys.push(key)
    }
  } catch {
    // Without storage there is nothing stored to reset.
  }
  return keys
}

/**
 * Puts the layout back to its defaults: the widths of the sidebar, the thread and the Ticket panels, and every folded section of the
 * person who is signed in (a fold key belongs to the person, see above). Returns what undoes it. The panes read their width again at the
 * announcement, so the change shows at once without a reload.
 */
export function resetLayout(): () => void {
  const before = layoutKeys().map((key) => [key, localStorage.getItem(key)] as const)
  for (const [key] of before) localStorage.removeItem(key)
  announce()
  return () => {
    for (const [key, value] of before) if (value !== null) localStorage.setItem(key, value)
    announce()
  }
}
