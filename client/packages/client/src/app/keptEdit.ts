import { clearOwnDraft, ownDraft, writeOwnDraft } from './tabDrafts'

/**
 * The unsaved text of an edit box that is open on something already saved (a Doc comment, a Ticket comment, a Ticket
 * description, a message or a reply; C-5, M63): kept in this browser, one per object and tab (see `tabDrafts`), with the
 * text and the revision the edit started from. A reload or a closed panel does not lose it; reopening offers it. Saving
 * it goes against the started revision, so a change made meanwhile gives the conflict view, never an overwrite.
 */
export const KEPT_EDIT_PREFIX = 'penfii.keptEdit.v1'
/** An edit untouched for this long is not offered again (as for comments). */
const KEEP_MS = 14 * 24 * 60 * 60 * 1000

export type KeptEdit = {
  /** What is in the box now. */
  text: string
  /** The saved text the edit started from (what a merge and the "changed?" check compare against). */
  initial: string
  /** The revision or version the edit started from. */
  version: number
}

export type KeptEditKind = 'doc-comment' | 'ticket-comment' | 'ticket-description' | 'message'

/** The key of one edit box; null while the person is not known yet. */
export function keptEditBase(userId: string | undefined, kind: KeptEditKind, id: string): string | null {
  return userId ? `${KEPT_EDIT_PREFIX}:${userId}:${kind}:${id}` : null
}

export function readKeptEdit(base: string | null, now = Date.now()): KeptEdit | null {
  if (!base) return null
  try {
    const parsed: unknown = JSON.parse(ownDraft(base) ?? 'null')
    if (!parsed || typeof parsed !== 'object') return null
    const record = parsed as Record<string, unknown>
    if (record.v !== 1 || typeof record.text !== 'string' || typeof record.initial !== 'string' || typeof record.version !== 'number' || typeof record.savedAt !== 'string') return null
    const at = Date.parse(record.savedAt)
    if (!Number.isFinite(at) || now - at > KEEP_MS) return null
    return { text: record.text, initial: record.initial, version: record.version }
  } catch {
    return null
  }
}

/** Keeps the edit while its text differs from where it started; an edit back at its start keeps nothing. */
export function keepEdit(base: string | null, edit: KeptEdit): void {
  if (!base) return
  if (edit.text === edit.initial) {
    clearOwnDraft(base)
    return
  }
  writeOwnDraft(base, JSON.stringify({ v: 1, ...edit, savedAt: new Date().toISOString() }))
}

export function dropKeptEdit(base: string | null): void {
  if (base) clearOwnDraft(base)
}

/** The offer's own controls, when this edit box has a kept edit: the Edit button goes to them instead of opening a second, empty edit. */
export function focusKeptEdit(base: string | null): boolean {
  if (!base || readKeptEdit(base) === null) return false
  const holder = [...document.querySelectorAll<HTMLElement>('[data-kept-edit]')].find((element) => element.dataset.keptEdit === base)
  const offer = holder?.querySelector<HTMLElement>('button')
  offer?.focus()
  return offer !== null && offer !== undefined
}
