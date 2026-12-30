import { dropExpiredDrafts } from './draftExpiry'
import { EDIT_DRAFT_PREFIX } from './editDraft'
import { dropExpiredNewDocDrafts, NEW_DOC_DRAFT_PREFIX } from './newDocDraft'

/**
 * Once at the start of the app, after this tab's id is claimed: every expired Doc draft goes, also of pages that are
 * never opened again (a shared computer).
 */
export async function sweepExpiredDocDrafts(): Promise<void> {
  await dropExpiredDrafts(EDIT_DRAFT_PREFIX)
  await dropExpiredNewDocDrafts(NEW_DOC_DRAFT_PREFIX)
}
