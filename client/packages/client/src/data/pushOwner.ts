/**
 * Who uses this browser, for the service worker (PFI-237). The truth is one `localStorage` value, changed only
 * synchronously, so every tab sees sign-ins and sign-outs in one order; the worker cannot read it, so it is mirrored
 * into one Cache Storage entry. Each change carries a new number: an answer is only recorded if the value is still the
 * one that stood when its request was sent.
 */
export const PUSH_OWNER_KEY = 'penfii.pushOwner'
/** Kept through a sign-out (see `purgeUserStorage`); holds nothing but that this person had push on here. */
export const PUSH_RESTORE_PREFIX = 'penfii.push.restore.'
const CACHE = 'penfii-push'
const ENTRY = '/penfii-push-owner'

/** The value storage would not take; null while storage holds the newest. */
let unstored: string | null = null

export function ownerStamp(): string | null {
  if (unstored !== null) return unstored
  try {
    return localStorage.getItem(PUSH_OWNER_KEY)
  } catch {
    return null
  }
}

/** An id, null for "nobody" (signed out), undefined when nothing was ever recorded. */
export function ownerOf(stamp: string | null): string | null | undefined {
  try {
    const user = stamp === null ? undefined : (JSON.parse(stamp) as { user?: unknown }).user
    return typeof user === 'string' || user === null ? user : undefined
  } catch {
    return undefined
  }
}

export function setOwner(user: string | null): void {
  const value = JSON.stringify({ user, n: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` })
  try {
    localStorage.setItem(PUSH_OWNER_KEY, value)
    unstored = null
  } catch {
    // This tab still has it.
    unstored = value
  }
}

/**
 * Writes the current value for the worker. A write that finishes is followed by another look, so whichever write
 * finishes last, in whichever tab, leaves the newest value.
 */
export async function mirrorOwner(): Promise<void> {
  if (typeof caches === 'undefined') return
  try {
    const cache = await caches.open(CACHE)
    try {
      for (let want = ownerStamp(); want !== null; want = ownerStamp()) {
        await cache.put(ENTRY, new Response(JSON.stringify({ user: ownerOf(want) })))
        if (ownerStamp() === want) return
      }
    } catch {
      // Better no record (the worker then names nothing) than an earlier person's.
      await cache.delete(ENTRY)
    }
  } catch {
    // Without Cache Storage, unsubscribing and the next sign-in's check are what is left.
  }
}

let answered: ((userId: string, since: string | null) => void) | null = null

/** The sign-in boundary listens here, so that the query list need not import it. */
export function onMeAnswered(listener: (userId: string, since: string | null) => void): void {
  answered = listener
}

/** `GET /v1/me` answered; `since` is `ownerStamp()` from before the request was sent. */
export function meAnswered(userId: string, since: string | null): void {
  answered?.(userId, since)
}
