import { clearSessionMemory } from './sessionMemory'
import { onlineManager, type QueryClient } from '@tanstack/react-query'
import { setNoticesUp } from '../data/freshness'
import { forgetUnsent } from './unsent'
import { endSession } from '@penfii/api-client'
import { LOCALE_STORAGE_KEY } from '../i18n/messages'
import { THEME_KEY } from '../design/theme'
import { closeAllProjectLive } from '../modules/work/live'
import { closeMediaViewer } from '../modules/files/mediaViewer'
import { finishPendingLogout, PENDING_LOGOUT_KEY, pendingLogout, SESSION_ID_KEY } from '../data/pendingLogout'
import { checkPushOwner, PUSH_RESTORE_PREFIX } from '../modules/push/pushDevice'
import { mirrorOwner, onMeAnswered, ownerOf, ownerStamp, PUSH_OWNER_KEY, setOwner } from '../data/pushOwner'
import { allowLiveSockets, closeAllLiveSockets } from '../realtime/liveSocket'
import { DISPLAY_KEYS } from '../design/display'
import { NAV_WIDTH_KEY, THREAD_WIDTH_KEY, TICKET_WIDTH_KEY } from '../shell/paneWidth'
import { LOGIN_EMAIL_KEY, LOGIN_KEEP_KEY, LOGIN_METHOD_KEY, LOGIN_PENDING_KEY } from '../modules/identity/loginMemory'
import { clearHighlightCache } from '../markdown/highlightCache'
import { SIGNED_OUT_NOTICE_KEY, sessionEnded } from './sessionExpiry'
import { DOC_DRAFT_SINCE_KEY } from '../modules/docs/draftExpiry'

/**
 * Whose state this tab holds. Everything one person reads or writes (query cache, requests in flight, drafts,
 * remembered places) belongs to them: it is cleared when they sign out, when the session ends, and when someone
 * else signs in. Query keys do not carry the person; the clearing at these moments is what separates people.
 */
const LAST_USER_KEY = 'penfii.lastUserId'
const RETURN_KEY = 'penfii.afterLogin'
/**
 * A person signed out on purpose in this browser and nobody has signed in since (M62). Another tab whose requests are
 * then refused learns from this that it was a sign-out, not an expiry: it clears what it holds and promises nothing.
 */
const SIGNED_OUT_KEY = 'penfii.signedOut'

/** Settings of the device, not of a person: kept across people. Every other `penfii.*` key is a person's. */
const DEVICE_KEYS = new Set([
  LOCALE_STORAGE_KEY, THEME_KEY, ...Object.values(DISPLAY_KEYS), NAV_WIDTH_KEY, THREAD_WIDTH_KEY, TICKET_WIDTH_KEY, LAST_USER_KEY, RETURN_KEY, SIGNED_OUT_KEY, SIGNED_OUT_NOTICE_KEY,
  // What the sign-in page remembers (a kept e-mail address, the last method, the keep-signed-in choice) is for the next
  // sign-in, whoever it is: signing out does not clear it, and the person removes it on the page.
  LOGIN_EMAIL_KEY, LOGIN_METHOD_KEY, LOGIN_KEEP_KEY, LOGIN_PENDING_KEY,
  // Who uses this browser, for the service worker: after a sign-out it says "nobody", and must go on saying so.
  PUSH_OWNER_KEY,
  // A sign-out still to be finished outlives the person it signs out.
  PENDING_LOGOUT_KEY,
  // When Doc drafts began to expire in this browser (PFI-307).
  DOC_DRAFT_SINCE_KEY,
  // How the history window is laid out in this browser (PFI-347): a preference, not anybody's text.
  'penfii.history.columns', 'penfii.history.list',
  // Of the browser's cookie, whoever's it is: the next answer of `me` writes it anew.
  SESSION_ID_KEY,
])

/** `<this><user>` in sessionStorage: the failed and unanswered sends of this tab (see `useOutboundMessage`). */
export const KEPT_SENDS_PREFIX = 'penfii.outbox.v1:'

/**
 * Sends this tab kept for somebody else go when a person signs in, also when this browser already knows them as the last
 * one: another tab may have signed them in, and that tab could not reach this one's storage.
 */
function dropOthersSends(userId: string): void {
  try {
    const others = Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.key(index))
      .filter((key): key is string => key !== null && key.startsWith(KEPT_SENDS_PREFIX) && key !== KEPT_SENDS_PREFIX + userId)
    for (const key of others) sessionStorage.removeItem(key)
  } catch {
    // A blocked storage holds nothing.
  }
}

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
    if (key?.startsWith('penfii.') && !DEVICE_KEYS.has(key) && !key.startsWith(PUSH_RESTORE_PREFIX)) keys.push(key)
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
/** The person asked to sign out, in this tab or in another one that told it, and nobody has signed in since (see `signedOutHere`). */
let signOutAsked = false

/**
 * Whether the person signed out (this tab asked, or was told by the tab that did) and nobody has signed in since. The sign-in page then shows its form without
 * asking the server whether a session exists: a sign-out the page gave up waiting for (PFI-021) may not have reached the
 * server yet, and a session that is still alive for that moment must not take the person back into the app they left
 * (whose reads would then be answered 401 once the server has ended it). A reload finishes that sign-out before it asks who is
 * signed in (PFI-254, `pendingLogout`).
 */
export function signedOutHere(): boolean {
  return signOutAsked
}

/** The session is over, by itself or by a sign-out (here or in another tab): leaving a screen asks nothing. */
export function sessionIsOver(): boolean {
  return signOutAsked || sessionEnded()
}

/**
 * Another tab of this browser signed the person out. Its request may still be on the way, so this tab's sign-in page must
 * not ask whether the session lives: the answer could be yes for that moment, and would take the person back into the app,
 * forget the sign-out, and have the refusal that follows say "expired, your text is kept" (M62).
 */
export function signedOutByAnotherTab(): void {
  signOutAsked = true
}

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
  setNoticesUp(true)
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
  // First, and without the network: from here on the service worker shows nothing of this person's pushes.
  noteSignedOut()
  signOutAsked = true
  try {
    localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()))
  } catch {
    // Without storage the other tabs cannot be told; each says its session ended when it is refused.
  }
  endSession()
  closeAllProjectLive()
  closeAllLiveSockets()
  void queryClient.cancelQueries()
  clearPending = true
  onlineManager.setOnline(false)
}

/** A session of this tab has ended and nobody has signed in since: nothing kept is to be read back into memory. */
let between = false
export function betweenSessions(): boolean {
  return between
}

/**
 * The session is over (signed out, expired). Requests of it are aborted and their answers refused, the caches go
 * (queries and highlighted code blocks), and with `forget` the person's saved state too. Cheap to call twice. A person whose session merely expired keeps
 * their saved state, so signing in again picks up where they were; it is purged if someone else signs in.
 */
export function endUserSession(queryClient: QueryClient, options: { forget: boolean; deferClear?: boolean }): void {
  tabUser = null
  between = true
  // Whoever signs in next in this tab, also the same person after an expiry, has their subscription looked at again.
  checkedFor = null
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
    setNoticesUp(true)
    allowLiveSockets()
  }
  clearHighlightCache()
  clearSessionMemory()
  // The viewer is mounted outside the screens: left open, the image or file would stay over the sign-in page.
  closeMediaViewer()
  // Unsent text was held in memory only for an access-ended screen of this session.
  forgetUnsent()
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

/** Whether a person signed out on purpose in this browser (in any tab) and nobody has signed in since. */
export function signedOutInThisBrowser(): boolean {
  try {
    return localStorage.getItem(SIGNED_OUT_KEY) !== null
  } catch {
    return false
  }
}

/** A sign-out was asked for in this browser. */
export function noteSignedOut(): void {
  setOwner(null)
  checkedFor = null
  void mirrorOwner()
}

/**
 * Keeps the record right for what this client did not do itself; call once, before the first `me` is sent. A tab of an
 * earlier version signs out without recording nobody, so its `penfii.signedOut` does it; and a write of the record that
 * was lost when a window closed is made again.
 */
export function startPushOwner(): () => void {
  const recordSignOut = () => {
    // Read now, not from the event: someone may have signed in since.
    if (signedOutInThisBrowser() && ownerOf(ownerStamp()) !== null) noteSignedOut()
  }
  const stopElsewhere = onSignOutElsewhere(recordSignOut)
  const finish = () => {
    if (pendingLogout()) void finishPendingLogout()
  }
  window.addEventListener('online', finish)
  const stop = () => {
    stopElsewhere()
    window.removeEventListener('online', finish)
  }
  recordSignOut()
  void mirrorOwner()
  return stop
}

/** Whose subscription this page has looked at since it was loaded. */
let checkedFor: string | null = null

/**
 * The server answered that `userId` is signed in; `since` is `ownerStamp()` from before the request was sent. An answer
 * that a sign-out (or another person's sign-in) has overtaken records nothing, in this tab or any other.
 */
function noteSignedIn(userId: string, since: string | null): void {
  // Overtaken, unless what overtook it is this same person's sign-in in another tab.
  if (ownerStamp() !== since && ownerOf(ownerStamp()) !== userId) return
  // Another tab signed out and this one, still showing the person, has not heard yet.
  if (tabUser !== null && signedOutInThisBrowser()) return
  // Also the same person signing in again in this tab, which changes no user id anywhere.
  signOutAsked = false
  try {
    localStorage.removeItem(SIGNED_OUT_KEY)
  } catch {
    // ignore
  }
  // After the mark is gone: no tab may see it next to a new person's record and take that for their sign-out.
  const before = ownerOf(ownerStamp())
  if (before !== userId) setOwner(userId)
  void mirrorOwner()
  if (before !== userId || checkedFor !== userId) {
    checkedFor = userId
    void checkPushOwner(userId, before)
  }
}

onMeAnswered(noteSignedIn)

/** The person this tab shows, from the moment they are known until their session ends here. */
let tabUser: string | null = null
/** When the server last answered that this browser has no session (ms); 0 once someone is signed in. */
let refusedAt = 0

export function noteSessionRefused(): void {
  refusedAt = Date.now()
}

/** When the server last refused this tab for want of a session: an answer the sign-in page need not ask for again. */
export function sessionRefusedAt(): number {
  return refusedAt
}

/**
 * Calls `fn` when another tab of this browser signs in someone else than this tab shows. The cookie is shared, so this
 * tab's requests are theirs from now on, while what it has read is the earlier person's (PFI-201).
 */
export function onUserChangedElsewhere(fn: () => void): () => void {
  const listener = (event: StorageEvent) => {
    if (event.key !== LAST_USER_KEY || event.newValue === null) return
    // What this tab kept for anyone else goes at once, not only when this tab next signs somebody in.
    dropOthersSends(event.newValue)
    if (tabUser !== null && event.newValue !== tabUser) fn()
  }
  window.addEventListener('storage', listener)
  return () => window.removeEventListener('storage', listener)
}

/** Calls `fn` when a person signs out on purpose in another tab of this browser. */
export function onSignOutElsewhere(fn: () => void): () => void {
  const listener = (event: StorageEvent) => {
    if (event.key === SIGNED_OUT_KEY && event.newValue !== null) fn()
  }
  window.addEventListener('storage', listener)
  return () => window.removeEventListener('storage', listener)
}

/** Who this tab has adopted and whose session has not ended since. */
export function adoptedUser(): string | null {
  return tabUser
}

/**
 * A person is signed in. When they are not who was signed in before, the earlier person's saved state is dropped. Nor
 * is anything kept when nobody is known to have been signed in (after a sign-out): a tab that wrote a draft after the
 * sign-out had cleared storage must not hand it to whoever signs in next.
 */
export function adoptUser(userId: string): boolean {
  between = false
  dropOthersSends(userId)
  signOutAsked = false
  refusedAt = 0
  tabUser = userId
  const before = lastUserId()
  const changed = before !== userId
  try {
    localStorage.removeItem(SIGNED_OUT_KEY)
  } catch {
    // ignore
  }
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
