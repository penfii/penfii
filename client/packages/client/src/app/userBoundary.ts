import { onlineManager, type QueryClient } from '@tanstack/react-query'
import { endSession } from '@penfii/api-client'
import { LOCALE_STORAGE_KEY } from '../i18n/messages'
import { THEME_KEY } from '../design/theme'
import { closeAllProjectLive } from '../modules/work/live'
import { allowLiveSockets, closeAllLiveSockets } from '../realtime/liveSocket'
import { NAV_WIDTH_KEY, THREAD_WIDTH_KEY, TICKET_WIDTH_KEY } from '../shell/paneWidth'
import { LOGIN_EMAIL_KEY, LOGIN_KEEP_KEY, LOGIN_METHOD_KEY, LOGIN_PENDING_KEY } from '../modules/identity/loginMemory'
import { clearHighlightCache } from '../richtext/highlightCache'

/**
 * Whose state this tab holds. Everything one person reads or writes (query cache, requests in flight, drafts,
 * remembered places) belongs to them: it is cleared when they sign out, when the session ends, and when someone
 * else signs in. Query keys do not carry the person; the clearing at these moments is what separates people.
 */
const LAST_USER_KEY = 'penfii.lastUserId'
const RETURN_KEY = 'penfii.afterLogin'

/** Settings of the device, not of a person: kept across people. Every other `penfii.*` key is a person's. */
const DEVICE_KEYS = new Set([
  LOCALE_STORAGE_KEY, THEME_KEY, NAV_WIDTH_KEY, THREAD_WIDTH_KEY, TICKET_WIDTH_KEY, LAST_USER_KEY, RETURN_KEY,
  // What the sign-in page remembers (a kept e-mail address, the last method, the keep-signed-in choice) is for the next
  // sign-in, whoever it is: signing out does not clear it, and the person removes it on the page.
  LOGIN_EMAIL_KEY, LOGIN_METHOD_KEY, LOGIN_KEEP_KEY, LOGIN_PENDING_KEY,
])

export function lastUserId(): string | null {
  try {
    return localStorage.getItem(LAST_USER_KEY)
  } catch {
    return null
  }
}

function purge(store: Storage): void {
  const keys: string[] = []
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index)
    if (key?.startsWith('penfii.') && !DEVICE_KEYS.has(key)) keys.push(key)
  }
  for (const key of keys) store.removeItem(key)
}

/** Removes what the last person saved in this browser (unsent documents, remembered views, seen markers, …). */
export function purgeUserStorage(): void {
  for (const open of [() => localStorage, () => sessionStorage]) {
    try {
      purge(open())
    } catch {
      // A blocked storage holds nothing to purge.
    }
  }
}

let clearPending = false
let clearTimer: number | undefined

// The browser's `online` event would lift the hold (the query client's online state is what holds the reads): while a
// person is being signed out it is ignored, and `completeUserSessionClear` sets the state from the browser when the hold ends.
onlineManager.setEventListener((setOnline) => {
  const online = () => {
    if (!clearPending) setOnline(true)
  }
  const offline = () => setOnline(false)
  window.addEventListener('online', online)
  window.addEventListener('offline', offline)
  return () => {
    window.removeEventListener('online', online)
    window.removeEventListener('offline', offline)
  }
})
/** The longest the cache of a person who has gone stays: the router normally takes them away within a frame or two. */
const CLEAR_AFTER_MS = 3000

/** Empties the cache that a deferred `endUserSession` left standing; harmless when nothing is pending. */
export function completeUserSessionClear(queryClient: QueryClient): void {
  if (!clearPending) return
  clearPending = false
  window.clearTimeout(clearTimer)
  queryClient.clear()
  allowLiveSockets()
  onlineManager.setOnline(typeof navigator === 'undefined' ? true : navigator.onLine)
}

/**
 * A person has asked to sign out: from now until the sign-out has answered, nothing reads for them. The server ends the
 * session while the answer is still on its way; a read that is on the wire or that the screens start in that time (a
 * list asked again, a socket's check) would be answered 401 for a session this tab itself is ending. So what is in
 * flight is stopped and no query reads, as in `endUserSession` with `deferClear`, which the caller then runs when the
 * sign-out has answered (with the answer or the failure alike, as before).
 */
export function holdUserReads(queryClient: QueryClient): void {
  endSession()
  closeAllProjectLive()
  closeAllLiveSockets()
  void queryClient.cancelQueries()
  clearPending = true
  onlineManager.setOnline(false)
}

/**
 * The session is over (signed out, expired). Requests of it are aborted and their answers refused, the caches go
 * (queries and highlighted code blocks), and with `forget` the person's saved state too. Cheap to call twice. A person whose session merely expired keeps
 * their saved state, so signing in again picks up where they were; it is purged if someone else signs in.
 */
export function endUserSession(queryClient: QueryClient, options: { forget: boolean; deferClear?: boolean }): void {
  endSession()
  closeAllProjectLive()
  closeAllLiveSockets()
  void queryClient.cancelQueries()
  if (options.deferClear) {
    // The signed-in screens are still mounted until the router has taken the person away. A query that was cut off just
    // now, or that is read from an emptied cache, would start over from them, and the session is already gone: each of
    // those reads would be answered 401. So no query reads until the caller has left (the cache is treated as offline,
    // which holds a query back without a request), and `completeUserSessionClear` then empties the cache and lets reads go.
    clearPending = true
    onlineManager.setOnline(false)
    window.clearTimeout(clearTimer)
    clearTimer = window.setTimeout(() => completeUserSessionClear(queryClient), CLEAR_AFTER_MS)
  } else {
    queryClient.clear()
    allowLiveSockets()
  }
  clearHighlightCache()
  if (options.forget) {
    purgeUserStorage()
    try {
      sessionStorage.removeItem(RETURN_KEY)
      localStorage.removeItem(LAST_USER_KEY)
    } catch {
      // ignore
    }
  }
}

/** A person is signed in. When they are not who was signed in before, the earlier person's saved state is dropped. */
export function adoptUser(userId: string): boolean {
  const before = lastUserId()
  const changed = before !== null && before !== userId
  if (changed) {
    purgeUserStorage()
    clearHighlightCache()
    try {
      sessionStorage.removeItem(RETURN_KEY)
    } catch {
      // ignore
    }
  }
  try {
    localStorage.setItem(LAST_USER_KEY, userId)
  } catch {
    // ignore
  }
  return changed
}
