import type { ReferenceCandidate } from '@penfii/contracts'
import type { Candidate } from '../markdown-editor/types'
import { mentionRank } from '../conversations/useMentionSearch'
import { formatMessageTime } from '../../format'
import { withRestrictedMark } from './candidates'

/**
 * One row design for `@` in every place people write: a name, and where it is. A person shows what tells them apart
 * (a username, "not in this channel", "(나)"), never the workspace's own name, which every person of the list shares;
 * a Ticket shows its key and Project; a Doc its place (Project or parent, only what this reader may see) and, when two
 * rows would still read the same, when it changed.
 */
export type RowLabels = { restricted: string; self: string; locale: string }

/** The signed-in person, as `@` may offer them. */
export type Writer = { id: string; displayName: string; username?: string | null } | null | undefined

/**
 * The writer, after the other people, when what was typed fits their name: a meeting note lists its writer too. The server
 * leaves the writer out of the people search and never notifies a person of their own mention (notify.rs `deliver`).
 */
export function withWriter(people: Candidate[], writer: Writer, query: string, labels: Pick<RowLabels, 'self'>): Candidate[] {
  if (!writer || people.some((row) => row.id === writer.id)) return people
  if (mentionRank(query, { name: writer.displayName, username: writer.username }) === null) return people
  return [...people, { kind: 'USER', id: writer.id, label: writer.displayName, name: writer.displayName, sublabel: labels.self }]
}

/** Tickets and Docs as rows: the title, then its key and place; same-looking Doc rows also say when they changed. */
export function objectRows(items: readonly ReferenceCandidate[], labels: RowLabels): Candidate[] {
  const where = (item: ReferenceCandidate) => [item.key, item.context].filter(Boolean).join(' · ') || undefined
  const seen = new Map<string, number>()
  for (const item of items) {
    const look = `${item.kind}\u0000${item.title}\u0000${where(item) ?? ''}`
    seen.set(look, (seen.get(look) ?? 0) + 1)
  }
  return items.map((item) => {
    const alike = (seen.get(`${item.kind}\u0000${item.title}\u0000${where(item) ?? ''}`) ?? 0) > 1
    const when = alike && item.kind === 'DOC' && item.updatedAt ? formatMessageTime(item.updatedAt, labels.locale) : undefined
    return {
      kind: item.kind,
      id: item.id,
      label: item.title,
      name: [item.key, item.title].filter(Boolean).join(' '),
      sublabel: withRestrictedMark(item, [where(item), when].filter(Boolean).join(' · ') || undefined, labels.restricted),
    }
  })
}
