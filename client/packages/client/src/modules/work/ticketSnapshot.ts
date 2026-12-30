import type { FieldChange, RevisionSnapshot, TicketField } from '@penfii/contracts'
import { estimateAsChange, scheduleAsChange } from './planValues'

/** The server's words for a parent the reader cannot read (ChangeLine puts them in the reader's language). */
const HIDDEN_TICKET = 'a ticket you cannot see'
/** A person, state, type or label whose name the revision did not keep (from before names were stored). */
export const UNNAMED = 'a name that was not kept'

/** A field of a stored revision other than its title and description; `requester` is one the Ticket's own fields do not list. */
export type SnapshotField = Exclude<TicketField, 'title' | 'description'> | 'requester'

/** A Project the reader may not read gives names without ids. */
type Ref = { id?: string; name: string | null }
/** `parts`: the labels one by one, and which of them the other revision does not have. */
export type Part = { name: string; marked: boolean }
type Stored = { field: SnapshotField; key: string; value: FieldChange['from']; refs: Ref[] }

const nameOf = (ref: Ref) => ref.name ?? UNNAMED
const byName = (a: Ref, b: Ref) => nameOf(a).localeCompare(nameOf(b))

/** The stored fields in the order the Ticket shows them: `key` says whether two differ, `value` is what a person reads. */
export function snapshotFields(snapshot: RevisionSnapshot): Stored[] {
  const named = (field: SnapshotField, ref: Ref | null): Stored =>
    ({ field, key: ref?.id ?? '', value: ref ? nameOf(ref) : null, refs: ref ? [ref] : [] })
  const plain = (field: SnapshotField, value: string | null): Stored => ({ field, key: value ?? '', value, refs: [] })
  const labels = [...snapshot.labels].sort(byName)
  const parent = snapshot.parent
  const estimate = estimateAsChange(snapshot.estimate, '')
  const schedule = scheduleAsChange(snapshot.schedule)
  return [
    named('status', snapshot.status),
    named('type', snapshot.type),
    plain('priority', snapshot.priority),
    named('assignee', snapshot.assignee),
    ...(snapshot.requester ? [named('requester', snapshot.requester)] : []),
    plain('dueOn', snapshot.dueOn),
    { field: 'labels', key: '', value: labels.map(nameOf), refs: labels },
    { field: 'parent', key: parent?.hidden ? HIDDEN_TICKET : parent?.id ?? '', value: parent ? (parent.hidden ? HIDDEN_TICKET : parent.key ?? null) : null, refs: [] },
    { field: 'estimate', key: estimate?.join(' ') ?? '', value: estimate, refs: [] },
    { field: 'schedule', key: schedule?.join(' ') ?? '', value: schedule, refs: [] },
  ]
}

/**
 * A state, type or label is the same when its id or its name is: a Ticket that moved has the same names under other
 * ids, or under none. A person is told by the id alone, two can share a name.
 */
const same = (field: SnapshotField, a: Ref, b: Ref) =>
  (a.id !== undefined && a.id === b.id) || (field !== 'assignee' && field !== 'requester' && a.name !== null && a.name === b.name)

/** The fields that differ between two revisions; a requester that only one of them recorded is not a change. */
export function changedFields(before: RevisionSnapshot, after: RevisionSnapshot) {
  const old = new Map(snapshotFields(before).map((stored) => [stored.field, stored]))
  return snapshotFields(after).flatMap((stored): { field: SnapshotField; from: FieldChange['from']; to: FieldChange['from']; parts?: { from: Part[]; to: Part[] } }[] => {
    const from = old.get(stored.field)
    if (!from) return []
    const row = { field: stored.field, from: from.value, to: stored.value }
    if (stored.refs.length === 0 && from.refs.length === 0) return from.key === stored.key ? [] : [row]
    const missing = (refs: Ref[], others: Ref[]) => refs.map((ref) => ({ name: nameOf(ref), marked: !others.some((other) => same(stored.field, ref, other)) }))
    const parts = { from: missing(from.refs, stored.refs), to: missing(stored.refs, from.refs) }
    if (![...parts.from, ...parts.to].some((part) => part.marked)) return []
    return [stored.field === 'labels' ? { ...row, parts } : row]
  })
}
