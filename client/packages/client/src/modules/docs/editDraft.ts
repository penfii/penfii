import { clearOwnDraft, discardOffered, findDraft, ownDraft, settleOwnDraft, takeDraft, writeOwnDraft } from '../../app/tabDrafts'
import { dropExpiredDrafts } from './draftExpiry'

type EditDraft = {
  v: 2
  markdown: string
  title: string
  /** The saved title at `baseRevision`: an access-ended view shows the title only if the person changed it. Absent in older drafts. */
  baseTitle?: string
  baseRevision: number
  /** The saved text at `baseRevision` (M51: my changes are put on top of a newer save from it). Absent in older drafts. */
  baseMarkdown?: string
  restoredFrom: number | null
  staleRestricted: number
  /** R1: the marker lines of a re-apply that are not settled yet; Save stays refused while the text holds them. */
  markers?: { mine: string; middle: string; theirs: string }
  savedAt: number
}

/** One draft per person, page and tab (M52): a save in one tab never removes another tab's unsaved text. */
/** Every edit draft of a Doc starts with this (the sign-out counts them, see `keptDrafts`). */
export const EDIT_DRAFT_PREFIX = 'penfii.doc.editDraft.v2'
export const editDraftBase = (userId: string, docId: string) => `${EDIT_DRAFT_PREFIX}:${userId}:${docId}`

function parse(raw: string): EditDraft | null {
  try {
    const draft = JSON.parse(raw) as Partial<EditDraft>
    return draft.v === 2 && typeof draft.markdown === 'string' && typeof draft.title === 'string'
      && typeof draft.baseRevision === 'number' && typeof draft.savedAt === 'number'
      && typeof draft.staleRestricted === 'number' && (draft.baseMarkdown === undefined || typeof draft.baseMarkdown === 'string')
      && (draft.baseTitle === undefined || typeof draft.baseTitle === 'string')
      && (draft.restoredFrom === null || typeof draft.restoredFrom === 'number')
      && (draft.markers === undefined || (typeof draft.markers === 'object' && draft.markers !== null
        && typeof draft.markers.mine === 'string' && typeof draft.markers.middle === 'string' && typeof draft.markers.theirs === 'string'))
      ? draft as EditDraft : null
  } catch {
    return null
  }
}

export type FoundEditDraft = {
  /** The draft this tab would continue: its own, else the newest of a closed tab. */
  draft: EditDraft | null
  /** Whose it is, for taking it over or discarding it. */
  tab: string | null
  /** Its stored value, so that only an unchanged one is discarded. */
  raw: string | null
  /** Drafts of closed tabs left besides it. */
  others: number
  /** Drafts of tabs still open, which stay with them. */
  elsewhere: number
}

export async function findEditDraft(userId: string, docId: string): Promise<FoundEditDraft> {
  await dropExpiredDrafts(editDraftBase(userId, docId))
  const found = await findDraft(editDraftBase(userId, docId), (raw) => parse(raw)?.savedAt ?? 0)
  const draft = found.raw === null ? null : parse(found.raw)
  return { draft, tab: draft ? found.tab : null, raw: draft ? found.raw : null, others: found.others, elsewhere: found.elsewhere }
}

/** This tab's own draft, read at once (the access-ended view shows it without waiting for the open-tab check). */
export function ownEditDraft(userId: string, docId: string): EditDraft | null {
  const raw = ownDraft(editDraftBase(userId, docId))
  return raw === null ? null : parse(raw)
}

/** This tab goes on with that draft (from now on it is this tab's own); false when it could not be taken. */
export function takeEditDraft(userId: string, docId: string, tab: string): Promise<boolean> {
  return takeDraft(editDraftBase(userId, docId), tab)
}

export function writeEditDraft(userId: string, docId: string, draft: Omit<EditDraft, 'v' | 'savedAt'>): void {
  // A refused write leaves the working draft with its unsaved-changes protection.
  writeOwnDraft(editDraftBase(userId, docId), JSON.stringify({ ...draft, v: 2, savedAt: Date.now() }))
}

/** This tab's draft was saved. */
export function settleEditDraft(userId: string, docId: string): void {
  settleOwnDraft(editDraftBase(userId, docId))
}

/** This tab's draft is left on purpose, or holds nothing that differs from the saved text. */
export function clearEditDraft(userId: string, docId: string): void {
  clearOwnDraft(editDraftBase(userId, docId))
}

/** The person discards the draft offered on the page (it may be another, closed tab's; see `discardOffered`). */
export function discardEditDraft(userId: string, docId: string, tab: string, raw: string): Promise<boolean> {
  return discardOffered(editDraftBase(userId, docId), tab, raw)
}
