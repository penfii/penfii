import type { LabelSet, TicketLabel, ViewFilter } from '@penfii/contracts'

/*
 * The label part of a View's filter (PFI-169). The older flat list `labelIds` means "any of these labels" and keeps meaning that.
 * `labelSets` are grouped conditions: inside a set any one matches, between sets and with the flat list every one has to hold.
 * A set's labels are stored as they were chosen, so a label that later moves to another group does not change a saved View.
 */

const setsOf = (filter: ViewFilter): LabelSet[] => filter.labelSets ?? []

/** The Label group a set is about: the group of its "no value" choice, otherwise where its first label sits now. */
function groupOfSet(set: LabelSet, labels: readonly TicketLabel[]): string | null {
  if (set.includeNone) return set.includeNone
  const first = set.labelIds[0]
  return first ? (labels.find((label) => label.id === first)?.groupId ?? null) : null
}

const nonEmpty = (set: LabelSet) => set.labelIds.length > 0 || Boolean(set.includeNone)

function withSets(filter: ViewFilter, labelSets: LabelSet[]): ViewFilter {
  return { ...filter, labelSets: labelSets.filter(nonEmpty) }
}

export function labelChecked(filter: ViewFilter, labelId: string): boolean {
  return filter.labelIds.includes(labelId) || setsOf(filter).some((set) => set.labelIds.includes(labelId))
}

export function noValueChecked(filter: ViewFilter, groupId: string): boolean {
  return setsOf(filter).some((set) => set.includeNone === groupId)
}

/** Ticks or unticks one label. A label of a group goes into that group's set; a label of no group into the flat list. */
export function toggleLabel(filter: ViewFilter, label: TicketLabel, labels: readonly TicketLabel[]): ViewFilter {
  if (labelChecked(filter, label.id)) {
    const without = (ids: string[]) => ids.filter((id) => id !== label.id)
    return withSets({ ...filter, labelIds: without(filter.labelIds) }, setsOf(filter).map((set) => ({ ...set, labelIds: without(set.labelIds) })))
  }
  if (!label.groupId) return { ...filter, labelIds: [...filter.labelIds, label.id] }
  const sets = setsOf(filter)
  const index = sets.findIndex((set) => groupOfSet(set, labels) === label.groupId)
  if (index === -1) return withSets(filter, [...sets, { labelIds: [label.id] }])
  return withSets(filter, sets.map((set, at) => (at === index ? { ...set, labelIds: [...set.labelIds, label.id] } : set)))
}

/** Ticks or unticks "no value" for one group: Tickets with none of its labels match. */
export function toggleNoValue(filter: ViewFilter, groupId: string, labels: readonly TicketLabel[]): ViewFilter {
  const sets = setsOf(filter)
  if (noValueChecked(filter, groupId)) {
    return withSets(filter, sets.map((set) => (set.includeNone === groupId ? { labelIds: set.labelIds } : set)))
  }
  const index = sets.findIndex((set) => groupOfSet(set, labels) === groupId)
  if (index === -1) return withSets(filter, [...sets, { labelIds: [], includeNone: groupId }])
  return withSets(filter, sets.map((set, at) => (at === index ? { ...set, includeNone: groupId } : set)))
}

/** Whether a Ticket's labels satisfy every label condition of the filter. */
export function matchesLabels(ticketLabels: readonly TicketLabel[], filter: ViewFilter): boolean {
  if (filter.labelIds.length > 0 && !ticketLabels.some((label) => filter.labelIds.includes(label.id))) return false
  return setsOf(filter).every((set) => {
    if (!nonEmpty(set)) return true
    if (ticketLabels.some((label) => set.labelIds.includes(label.id))) return true
    return Boolean(set.includeNone) && !ticketLabels.some((label) => label.groupId === set.includeNone)
  })
}

/** The sets in one normal form (ids sorted, sets ordered), so two equal Views compare equal. */
export function normalizeLabelSets(sets: readonly LabelSet[] | undefined): LabelSet[] {
  return (sets ?? [])
    .filter(nonEmpty)
    .map((set) => ({ labelIds: [...new Set(set.labelIds)].sort(), ...(set.includeNone ? { includeNone: set.includeNone } : {}) }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}
