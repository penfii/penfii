import { useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'

/** The layout used until the Workspace's own is read, and when it cannot be: every field, in the built-in order. */
const DEFAULT_ORDER = ['status', 'type', 'priority', 'labels', 'creator', 'requester', 'assignee', 'watchers', 'dueOn', 'estimate', 'schedule', 'sprint', 'milestones', 'createdAt', 'updatedAt']

/**
 * Which Ticket fields the detail shows and in what order (the Workspace's "Ticket fields" setting). Display only:
 * a hidden field is still in every answer of the API. The status is always shown.
 */
export function useFieldLayout(workspaceId: string) {
  const settings = useQuery({ ...queries.ticketFieldSettings(workspaceId), enabled: workspaceId.length > 0 })
  const keys = settings.data ? settings.data.groups.flatMap((group) => group.fields.filter((field) => field.visible || field.locked).map((field) => field.key)) : DEFAULT_ORDER
  return {
    shown: (key: string) => keys.includes(key),
    /** Sorts rows by the configured order. */
    sort: <T extends { key: string }>(rows: T[]): T[] => rows.filter((row) => keys.includes(row.key)).sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key)),
  }
}
