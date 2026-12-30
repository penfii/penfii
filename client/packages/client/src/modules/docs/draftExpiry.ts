/**
 * How long the browser keeps a Doc draft, an edit of a page or a new page (PFI-307): 14 days after it was last changed.
 * The days are counted from the latest of three times: the last change (`savedAt`), the last time an open editor with
 * the draft was hidden or closed (`seenAt`) and the first start of a version that expires drafts in this browser.
 * A draft of another tab goes only when that tab is known to be closed (see `dropDraft`).
 */
import { KEEP_MS } from '../../app/keptEdit'
import { dropDraft, ownDraft, writeOwnDraft } from '../../app/tabDrafts'
import { useEffect } from 'react'

/** A setting of the browser, not of a person: a sign-out keeps it. */
export const DOC_DRAFT_SINCE_KEY = 'penfii.docDraftExpiry.since'

/** When drafts began to expire here; null when this cannot be kept, and then nothing is removed. */
function since(now: number): number | null {
  try {
    const at = Number(localStorage.getItem(DOC_DRAFT_SINCE_KEY) ?? Number.NaN)
    if (at > 0 && at <= now) return at
    // Missing, unreadable or ahead of the clock (it was set back): the days start now.
    localStorage.setItem(DOC_DRAFT_SINCE_KEY, String(now))
    return now
  } catch {
    return null
  }
}

function expired(raw: string, from: number, now: number): boolean {
  let savedAt = 0
  let seenAt = 0
  try {
    const draft = JSON.parse(raw) as { savedAt?: unknown; seenAt?: unknown }
    if (typeof draft.savedAt === 'number') savedAt = draft.savedAt
    if (typeof draft.seenAt === 'number') seenAt = draft.seenAt
  } catch {
    // An unreadable draft is as old as the first start.
  }
  return now - Math.max(savedAt, seenAt, from) > KEEP_MS
}

/** Whether a stored draft is past its time. */
export function isExpiredDraft(raw: string, now = Date.now()): boolean {
  const from = since(now)
  return from !== null && expired(raw, from, now)
}

/**
 * Removes the expired drafts under `scope`: a key prefix of the form `<prefix>[:<user>[:<object>]]`, or the key of one
 * object, whose drafts are `<prefix>:<user>:<object>` and `…:<tab>`. Answers the keys it removed.
 */
export async function dropExpiredDrafts(scope: string): Promise<string[]> {
  const now = Date.now()
  const from = since(now)
  if (from === null) return []
  const removed: string[] = []
  try {
    // The keys first: removing while walking by index would skip some.
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    for (const key of keys) {
      if (key === null || (key !== scope && !key.startsWith(`${scope}:`))) continue
      const parts = key.split(':')
      if (parts.length < 3 || parts.length > 4) continue
      const raw = localStorage.getItem(key)
      if (raw === null || !expired(raw, from, now)) continue
      await dropDraft(parts.slice(0, 3).join(':'), parts[3] ?? '', raw)
      if (localStorage.getItem(key) === null) removed.push(key)
    }
  } catch {
    // Without storage there is nothing to remove.
  }
  return removed
}

/** Notes that this tab's draft of `base` was still open in an editor now. The time of its last change stays. */
function markSeen(base: string): void {
  const raw = ownDraft(base)
  if (raw === null) return
  try {
    writeOwnDraft(base, JSON.stringify({ ...(JSON.parse(raw) as object), seenAt: Date.now() }))
  } catch {
    // An unreadable draft is left as it is.
  }
}

/** While an editor of the draft `base` is open: notes it when the page is hidden or goes (a reload, a closed tab). */
export function useMarkDraftSeen(base: string | null): void {
  useEffect(() => {
    if (base === null) return
    const gone = () => markSeen(base)
    const hidden = () => { if (document.visibilityState === 'hidden') markSeen(base) }
    window.addEventListener('pagehide', gone)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      window.removeEventListener('pagehide', gone)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [base])
}
