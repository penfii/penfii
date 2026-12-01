/**
 * The choice on the consent page, kept for this tab across a full-page round trip it cannot avoid: signing in
 * again with an external provider to approve a high-risk scope, or signing in again after the session ended while
 * the person was deciding. Nothing secret is kept (no token, no password): the request, the person, the app and the
 * scopes they had checked, for a short time.
 *
 * A kept choice is only ever shown again, never sent by itself: back on the page it is restored when it belongs to
 * the same request, person and app, the request is still open, it is recent, and the server says this session proved
 * itself after the choice was kept (`lastReauthAt` of the current session; a value in the address proves nothing).
 * Otherwise it is dropped. Someone else signing in, or signing out, drops it with the rest of the person's tab state
 * (it is a `penfii.*` key, see `userBoundary`).
 */

const KEY = 'penfii.consent.selection'

/** How long a kept choice may wait for the person to come back. */
export const SELECTION_MAX_AGE_MS = 15 * 60 * 1000

export type SavedSelection = {
  requestId: string
  userId: string
  clientId: string
  scopes: string[]
  /** When it was kept, by this browser's clock (for the age limit only). */
  savedAt: number
  /** Why: the person left to prove themselves with a provider, or a decision was being sent. */
  reason: 'provider' | 'submit'
  /**
   * `lastReauthAt` of the current session when the page opened, by the server's clock, when it was known. Coming back,
   * the session must have proved itself after this; without it, after `savedAt`.
   */
  reauthBefore: string | null
  reauthKnown: boolean
}

function isSaved(value: unknown): value is SavedSelection {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.requestId === 'string' &&
    typeof record.userId === 'string' &&
    typeof record.clientId === 'string' &&
    Array.isArray(record.scopes) &&
    record.scopes.every((scope) => typeof scope === 'string') &&
    typeof record.savedAt === 'number' &&
    (record.reason === 'provider' || record.reason === 'submit') &&
    (record.reauthBefore === null || typeof record.reauthBefore === 'string') &&
    typeof record.reauthKnown === 'boolean'
  )
}

function read(): SavedSelection | null {
  try {
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    return isSaved(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function saveSelection(selection: SavedSelection): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(selection))
  } catch {
    // Blocked storage: coming back starts from the default choice.
  }
}

export function dropSelection(): void {
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    // ignore
  }
}

/** The kept choice for `requestId`. One kept for another request is dropped unread. */
export function selectionFor(requestId: string): SavedSelection | null {
  const saved = read()
  if (saved && saved.requestId !== requestId) {
    dropSelection()
    return null
  }
  return saved
}

/** Whether a choice is waiting for a sign-in to come back to (the sign-in page says so). */
export function selectionWaiting(now = Date.now()): boolean {
  const saved = read()
  return saved !== null && now - saved.savedAt <= SELECTION_MAX_AGE_MS
}

export type RestoreContext = {
  requestId: string
  userId: string
  clientId: string
  /** When the request ends (server). */
  expiresAt: string
  /** `lastReauthAt` of the current session now (server), or null when unknown. */
  currentReauthAt: string | null
  now: number
}

/** Whether a kept choice may be shown again on the page described by `context` (see the module comment). */
export function canRestore(saved: SavedSelection, context: RestoreContext): boolean {
  if (saved.requestId !== context.requestId || saved.userId !== context.userId || saved.clientId !== context.clientId) return false
  const age = context.now - saved.savedAt
  if (age < 0 || age > SELECTION_MAX_AGE_MS) return false
  const ends = Date.parse(context.expiresAt)
  if (!Number.isFinite(ends) || ends <= context.now) return false
  if (context.currentReauthAt === null) return false
  const proved = Date.parse(context.currentReauthAt)
  if (!Number.isFinite(proved)) return false
  if (saved.reauthKnown) {
    if (saved.reauthBefore === null) return true
    const before = Date.parse(saved.reauthBefore)
    return Number.isFinite(before) && proved > before
  }
  return proved >= saved.savedAt
}
