import { COMMENT_DRAFT_PREFIX } from './useKeptDraft'
import { KEPT_EDIT_PREFIX } from './keptEdit'
import { EDIT_DRAFT_PREFIX } from '../modules/docs/editDraft'
import { NEW_DOC_DRAFT_PREFIX } from '../modules/docs/newDocDraft'
import { TICKET_DRAFT_PREFIX } from '../modules/work/ticketDraft'

/**
 * What is written but not sent and kept in this browser, by every tab (they all keep it in localStorage): Doc edits and
 * new Docs, new tickets, comments. A sign-out removes all of it (M62), so it asks first and names these. A chat draft is
 * kept on the server and is not counted.
 */
export type KeptDrafts = { docs: number; tickets: number; comments: number }

/** `parts`: how many `:`-separated parts name one object after the prefix; a further part is the tab that wrote it. */
const KINDS: { prefix: string; parts: number; kind: keyof KeptDrafts }[] = [
  { prefix: EDIT_DRAFT_PREFIX, parts: 2, kind: 'docs' },
  { prefix: NEW_DOC_DRAFT_PREFIX, parts: 2, kind: 'docs' },
  { prefix: TICKET_DRAFT_PREFIX, parts: 4, kind: 'tickets' },
  { prefix: COMMENT_DRAFT_PREFIX, parts: 3, kind: 'comments' },
  { prefix: KEPT_EDIT_PREFIX, parts: 3, kind: 'comments' },
]

export function keptDrafts(): KeptDrafts {
  const objects: Record<keyof KeptDrafts, Set<string>> = { docs: new Set(), tickets: new Set(), comments: new Set() }
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (!key) continue
      for (const { prefix, parts, kind } of KINDS) {
        if (!key.startsWith(`${prefix}:`)) continue
        // Two tabs writing the same object keep two drafts: it is still one object.
        objects[kind].add(`${prefix}:${key.slice(prefix.length + 1).split(':').slice(0, parts).join(':')}`)
      }
    }
  } catch {
    // Without storage nothing is kept.
  }
  return { docs: objects.docs.size, tickets: objects.tickets.size, comments: objects.comments.size }
}
