import { clearOwnDraft, dropDraft, findDraft, ownDraft, settleOwnDraft, writeOwnDraft } from './tabDrafts'

/**
 * The unsaved text of an edit box that is open on something already saved (a Doc comment, a Ticket comment, a Ticket
 * description, a message or a reply; C-5, M63): kept in this browser, one per object and tab (see `tabDrafts`), with the
 * text and the revision the edit started from. A reload or a closed panel does not lose it; reopening offers it. Saving
 * it goes against the started revision, so a change made meanwhile gives the conflict view, never an overwrite.
 */
export const KEPT_EDIT_PREFIX = 'penfii.keptEdit.v1'
/** An edit untouched for this long is not offered again, and is removed (as for comments). */
export const KEEP_MS = 14 * 24 * 60 * 60 * 1000

export type KeptEdit = {
  /** What is in the box now. */
  text: string
  /** The saved text the edit started from (what a merge and the "changed?" check compare against). */
  initial: string
  /** The revision or version the edit started from. */
  version: number
}

export type KeptEditKind = 'doc-comment' | 'ticket-comment' | 'ticket-description' | 'message' | FieldEditKind
/** Fields edited in place that are not a comment, a message or a description of a Ticket (UI-4 P-2). */
export type FieldEditKind = 'ticket-title' | 'sprint-goal' | 'milestone-description' | 'channel-description'

/** The key of one edit box; null while the person is not known yet. */
export function keptEditBase(userId: string | undefined, kind: KeptEditKind, id: string): string | null {
  return userId ? `${KEPT_EDIT_PREFIX}:${userId}:${kind}:${id}` : null
}

/** The kept edit a stored value holds, and when it was written; null for an unreadable or too old one. */
export function parseKeptEdit(raw: string | null, now = Date.now()): (KeptEdit & { savedAt: number }) | null {
  try {
    const parsed: unknown = JSON.parse(raw ?? 'null')
    if (!parsed || typeof parsed !== 'object') return null
    const record = parsed as Record<string, unknown>
    if (record.v !== 1 || typeof record.text !== 'string' || typeof record.initial !== 'string' || typeof record.version !== 'number' || typeof record.savedAt !== 'string') return null
    const at = Date.parse(record.savedAt)
    if (!Number.isFinite(at) || now - at > KEEP_MS) return null
    return { text: record.text, initial: record.initial, version: record.version, savedAt: at }
  } catch {
    return null
  }
}

/** This tab's own kept edit. */
export function readKeptEdit(base: string | null, now = Date.now()): KeptEdit | null {
  const kept = base ? parseKeptEdit(ownDraft(base), now) : null
  return kept ? { text: kept.text, initial: kept.initial, version: kept.version } : null
}

/** The boxes with a kept edit of any tab. Listed once for a drawing: a long conversation asks once per message of mine. */
let listed: Set<string> | null = null

function listKeptEdits(): Set<string> {
  const bases = new Set<string>()
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (!key?.startsWith(`${KEPT_EDIT_PREFIX}:`)) continue
      // `<prefix>:<user>:<kind>:<id>`, then the tab that wrote it.
      const parts = key.split(':')
      if (parseKeptEdit(localStorage.getItem(key))) bases.add(parts.slice(0, 4).join(':'))
    }
  } catch {
    // Without storage nothing is kept.
  }
  return bases
}

/** Whether some tab kept an edit for this box. Cheap and at once; whether it may be taken is `findKeptEdit`'s answer. */
export function hasKeptEdit(base: string | null): boolean {
  if (!base) return false
  if (!listed) {
    listed = listKeptEdits()
    queueMicrotask(() => { listed = null })
  }
  return listed.has(base)
}

export type FoundKeptEdit = { edit: KeptEdit; tab: string; raw: string }

/** The edit this tab would continue: its own, else the newest of a closed tab. Too old or unreadable ones met on the way go. */
export async function findKeptEdit(base: string): Promise<FoundKeptEdit | null> {
  let last: string | null = null
  for (;;) {
    const found = await findDraft(base, (raw) => parseKeptEdit(raw)?.savedAt ?? 0)
    if (found.raw === null || found.tab === null) return null
    const kept = parseKeptEdit(found.raw)
    if (kept) return { edit: { text: kept.text, initial: kept.initial, version: kept.version }, tab: found.tab, raw: found.raw }
    // The same one again: it could not be removed (its tab cannot be told to be closed).
    if (last === found.raw) return null
    last = found.raw
    await dropDraft(base, found.tab, found.raw)
    listed = null
  }
}

/** Keeps the edit while its text differs from where it started; an edit back at its start keeps nothing. */
export function keepEdit(base: string | null, edit: KeptEdit): void {
  if (!base) return
  listed = null
  if (edit.text === edit.initial) {
    clearOwnDraft(base)
    return
  }
  writeOwnDraft(base, JSON.stringify({ v: 1, ...edit, savedAt: new Date().toISOString() }))
}

export function dropKeptEdit(base: string | null): void {
  listed = null
  if (base) clearOwnDraft(base)
}

/** The edit was saved: an original it was copied from (no Web Locks) goes with it. */
export function settleKeptEdit(base: string | null): void {
  listed = null
  if (base) settleOwnDraft(base)
}

/**
 * `sent` was saved, also when its box is gone by now: that text is not unsaved any more. Anything else kept meanwhile
 * (typed since) stays.
 */
export function settleSentEdit(base: string | null, sent: string): void {
  if (readKeptEdit(base)?.text.trim() === sent.trim()) settleKeptEdit(base)
}

/** The offers on screen, told what an Edit control found: their own search may be older than the other tab's closing. */
const offers = new Map<string, (found: FoundKeptEdit) => void>()

export function watchKeptOffer(base: string, show: (found: FoundKeptEdit) => void): () => void {
  offers.set(base, show)
  return () => {
    if (offers.get(base) === show) offers.delete(base)
  }
}

/**
 * For an Edit control: true when a kept edit is being offered instead, and the focus goes to the offer. Where there turns out
 * to be nothing to offer (its tab is open) or nowhere to offer it, `otherwise` opens the edit: the control always does one.
 */
export function focusKeptEdit(base: string | null, otherwise: () => void): boolean {
  if (!base || !hasKeptEdit(base)) return false
  const shown = [...document.querySelectorAll<HTMLElement>('[data-kept-edit]')].find((element) => element.dataset.keptEdit === base)?.querySelector<HTMLElement>('button')
  if (shown) {
    shown.focus()
    return true
  }
  void findKeptEdit(base).catch(() => null).then((found) => {
    const show = offers.get(base)
    if (found && show) show(found)
    else otherwise()
  })
  return true
}
