/**
 * A sign-out that may not have reached the server (PFI-254). The mark is written before the request leaves and goes
 * when it is answered. While it stands, this browser counts as signed out and the sign-out is sent again; it names the
 * session it means, so a session made since is left alone. It holds no credential.
 */
import { LOGOUT_WAIT_MS, withSignal } from '@penfii/api-client'
import type { Me } from '@penfii/contracts'
import { api } from '../api'
import { PUSH_RESTORE_PREFIX } from './pushOwner'

export const PENDING_LOGOUT_KEY = 'penfii.pendingLogout'
const LOCK = 'penfii.logout'

interface Pending {
  sessionId: string
  /** Who had push here, so that finishing the sign-out keeps that wish like a sign-out that worked (PFI-237). */
  restorePushFor: string | null
}

/**
 * The web session of this browser's cookie, as the server last told any tab: the cookie is shared, so this is too. A tab
 * that kept its own copy would name a session that another tab has since replaced.
 */
export const SESSION_ID_KEY = 'penfii.sessionId'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const uuid = (value: unknown): string | null => typeof value === 'string' && UUID.test(value) ? value : null

function storedSession(): string | null {
  try {
    return uuid(localStorage.getItem(SESSION_ID_KEY))
  } catch {
    return null
  }
}

/** `GET /v1/me`, keeping the session it names. Every reader of `me` goes through here. */
export async function readMe(): Promise<Me> {
  const before = storedSession()
  const me = await api.me()
  try {
    // Not over a value another tab wrote while this answer was on its way: that one is newer.
    if (uuid(me.sessionId) && storedSession() === before) localStorage.setItem(SESSION_ID_KEY, me.sessionId as string)
  } catch {
    // Without storage no sign-out is kept either.
  }
  return me
}

function read(): Pending | null {
  try {
    const value = JSON.parse(localStorage.getItem(PENDING_LOGOUT_KEY) ?? 'null') as Partial<Pending> | null
    const sessionId = uuid(value?.sessionId)
    // Anything else in this place is not a mark: the server could never be asked about it.
    return sessionId ? { sessionId, restorePushFor: value?.restorePushFor ?? null } : null
  } catch {
    return null
  }
}

export function pendingLogout(): boolean {
  return read() !== null
}

export function markPendingLogout(restorePushFor: string | null): void {
  // A second call (push turned out to be on) keeps the session the sign-out was asked for.
  const sessionId = read()?.sessionId ?? storedSession()
  if (!sessionId) return
  try {
    localStorage.setItem(PENDING_LOGOUT_KEY, JSON.stringify({ sessionId, restorePushFor } satisfies Pending))
  } catch {
    // Without storage the sign-out is only tried now.
  }
}

export function clearPendingLogout(): void {
  try {
    localStorage.removeItem(PENDING_LOGOUT_KEY)
  } catch {
    // ignore
  }
}

/**
 * One finishing request at a time, across tabs: a sign-in waits for the one on its way, whose late answer would
 * otherwise take the new cookie. Nobody waits longer than a request may take.
 */
async function withLogoutLock<T>(work: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return work()
  return await navigator.locks.request(LOCK, { signal: AbortSignal.timeout(LOGOUT_WAIT_MS) }, work) as T
}

/** The look at `me` after a failed finish, given up after the same wait as the sign-out itself. */
async function sessionHeld(): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LOGOUT_WAIT_MS)
  try {
    return uuid((await withSignal(controller.signal, readMe)).sessionId)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Sends the marked sign-out again. True when no sign-out is left to finish. Never rejects, and settles within three times
 * `LOGOUT_WAIT_MS` at most (another tab's turn, the sign-out, the look at `me`); twice when no other tab is finishing.
 */
export async function finishPendingLogout(): Promise<boolean> {
  try {
    await withLogoutLock(async () => {
      const pending = read()
      if (!pending) return
      try {
        await api.logout({ sessionId: pending.sessionId })
      } catch (error) {
        // Refused by a server that otherwise answers: if the cookie is another session's by now, there is nothing left to
        // finish here. The same session, or no answer, keeps the browser signed out.
        const holds = await sessionHeld()
        if (!holds || holds === pending.sessionId) throw error
        clearPendingLogout()
        return
      }
      clearPendingLogout()
      if (pending.restorePushFor) localStorage.setItem(`${PUSH_RESTORE_PREFIX}${pending.restorePushFor}`, '1')
    })
  } catch {
    // Still not reached: the mark stays.
  }
  return !pendingLogout()
}
