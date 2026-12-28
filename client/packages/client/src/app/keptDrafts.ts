import { COMMENT_DRAFT_PREFIX } from './useKeptDraft'
import { KEEP_MS, KEPT_EDIT_PREFIX } from './keptEdit'
import { removeDraftKey } from './tabDrafts'
import { EDIT_DRAFT_PREFIX } from '../modules/docs/editDraft'
import { NEW_DOC_DRAFT_PREFIX } from '../modules/docs/newDocDraft'
import { TICKET_DRAFT_PREFIX } from '../modules/work/ticketDraft'

/**
 * What is written but not sent and kept in this browser, by every tab (they all keep it in localStorage): Doc edits and
 * new Docs, new tickets, comments, and edits of messages, Ticket descriptions and fields edited in place. A sign-out removes all of it (M62), so it asks first and names these. A chat draft is
 * kept on the server and is not counted.
 */
export type KeptDrafts = { docs: number; tickets: number; comments: number; messages: number; descriptions: number; fields: number }

/**
 * `parts`: how many `:`-separated parts name one object after the prefix; a further part is the tab that wrote it. A new
 * Doc is one object per tab. A ticket form started from a message, a Doc or a parent has an origin of two parts.
 */
const KINDS: { prefix: string; parts: (rest: string[]) => number; kind: (rest: string[]) => keyof KeptDrafts }[] = [
  { prefix: EDIT_DRAFT_PREFIX, parts: () => 2, kind: () => 'docs' },
  { prefix: NEW_DOC_DRAFT_PREFIX, parts: () => 3, kind: () => 'docs' },
  { prefix: TICKET_DRAFT_PREFIX, parts: (rest) => (rest[3] === 'project' ? 4 : 5), kind: () => 'tickets' },
  { prefix: COMMENT_DRAFT_PREFIX, parts: () => 3, kind: () => 'comments' },
  // `<user>:<kind>:<id>`: an edit of a message or of a Ticket description is not a comment to the person who wrote it.
  { prefix: KEPT_EDIT_PREFIX, parts: () => 3, kind: ([, edited]) => (edited === 'message' ? 'messages' : edited === 'ticket-description' ? 'descriptions' : edited === 'ticket-comment' || edited === 'doc-comment' ? 'comments' : 'fields') },
]

/** An edit or a comment left for longer than it is offered for. An unreadable date is left alone. */
function expired(key: string, now: number): boolean {
  if (!key.startsWith(`${KEPT_EDIT_PREFIX}:`) && !key.startsWith(`${COMMENT_DRAFT_PREFIX}:`)) return false
  try {
    const at = Date.parse((JSON.parse(localStorage.getItem(key) ?? 'null') as { savedAt?: string } | null)?.savedAt ?? '')
    return now - at > KEEP_MS
  } catch {
    return false
  }
}

/** What a sign-out would lose. What is too old to be offered is removed here and not counted. */
export function keptDrafts(): KeptDrafts {
  const objects: Record<keyof KeptDrafts, Set<string>> = { docs: new Set(), tickets: new Set(), comments: new Set(), messages: new Set(), descriptions: new Set(), fields: new Set() }
  try {
    const now = Date.now()
    // The keys first: removing while walking by index would skip some.
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    for (const key of keys) {
      if (!key) continue
      if (expired(key, now)) {
        removeDraftKey(key)
        continue
      }
      for (const { prefix, parts, kind } of KINDS) {
        if (!key.startsWith(`${prefix}:`)) continue
        // Two tabs writing the same object keep two drafts: it is still one object.
        const rest = key.slice(prefix.length + 1).split(':')
        objects[kind(rest)].add(`${prefix}:${rest.slice(0, parts(rest)).join(':')}`)
      }
    }
  } catch {
    // Without storage nothing is kept.
  }
  return { docs: objects.docs.size, tickets: objects.tickets.size, comments: objects.comments.size, messages: objects.messages.size, descriptions: objects.descriptions.size, fields: objects.fields.size }
}
