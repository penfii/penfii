import { useQuery } from '@tanstack/react-query'
import type { LabelGroup, TicketLabel } from '@penfii/contracts'
import { queries } from '../../data/queries'

/** Labels in group order (a label of no group last), then by name: how every list of a Ticket's labels is shown (PFI-169). */
export function orderLabels<T extends TicketLabel>(labels: readonly T[], groups: readonly LabelGroup[]): T[] {
  const position = new Map(groups.map((group) => [group.id, group.position]))
  const rank = (label: TicketLabel) => (label.groupId ? (position.get(label.groupId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER)
  return [...labels].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

/** The Project's label groups, for ordering and naming labels; empty while they load or when they cannot be read. */
export function useLabelGroups(projectId: string): { groups: LabelGroup[]; nameOf: (label: TicketLabel) => string | null; order: <T extends TicketLabel>(labels: readonly T[]) => T[] } {
  const found = useQuery({ ...queries.labelGroups(projectId), staleTime: 60_000 })
  const groups = found.data ?? []
  const names = new Map(groups.map((group) => [group.id, group.name]))
  return {
    groups,
    nameOf: (label) => (label.groupId ? (names.get(label.groupId) ?? null) : null),
    order: (labels) => orderLabels(labels, groups),
  }
}
