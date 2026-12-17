import { isApiError } from '@penfii/api-client'
import type { Channel, Project, SpaceLifecycleExpected } from '@penfii/contracts'
import { isArchivedTeam } from './teamState'

/**
 * Archived and in the trash are two independent marks of a Project or a channel (PFI-156). The Space the client reads leaves
 * out whatever is in the trash, so what the client sees is live or archived; the trash is read through its own lists.
 */
type Archivable = { archivedAt?: string | null }

export const isArchived = (item: Archivable | null | undefined): boolean => Boolean(item?.archivedAt)

/** The Projects that take new work: a new Ticket, a move, a copy, a mirror, a Doc or an Automation is never aimed at an archived one. */
export function liveProjects<T extends Archivable>(projects: readonly T[]): T[] {
  return projects.filter((project) => !isArchived(project))
}

/** What makes a channel read-only, the first of Project, Team and channel (the one to lift first), as the server words it. */
export type ReadOnlyBy = 'PROJECT' | 'TEAM' | 'CHANNEL'

export function channelReadOnlyBy(
  channel: Pick<Channel, 'archivedAt'> | undefined,
  project: Archivable | undefined,
  team: { archivedAt?: string | null } | undefined,
): ReadOnlyBy | null {
  if (!channel) return null
  if (isArchived(project)) return 'PROJECT'
  if (isArchivedTeam(team)) return 'TEAM'
  if (isArchived(channel)) return 'CHANNEL'
  return null
}

/** The channels of the Space that are archived on their own or through their Project (read-only for that reason, not the Team's). */
export function isArchivedChannel(channel: Channel, projects: readonly Project[]): boolean {
  return isArchived(channel) || isArchived(projects.find((project) => project.id === channel.projectId))
}

/** The state a command was issued from, for `expectedState`. */
export function stateOf(item: Archivable): SpaceLifecycleExpected {
  return isArchived(item) ? 'ARCHIVED' : 'ACTIVE'
}

/** What a failed lifecycle command means for the screen. */
export type LifecycleFailure = 'same' | 'changed' | 'trashed' | 'forbidden' | 'gone' | 'uncertain' | 'rejected'

export function lifecycleFailure(caught: unknown): LifecycleFailure {
  if (!isApiError(caught)) return 'uncertain'
  if (caught.status === 409) {
    if (caught.code === 'state_changed') return 'changed'
    // `project_not_trashed` and `project_already_trashed` also end in "_trashed": the state-already-as-asked codes are read first.
    if (/_(already_archived|not_archived|already_trashed|not_trashed)$/.test(caught.code)) return 'same'
    if (caught.code.endsWith('_trashed')) return 'trashed'
    return 'rejected'
  }
  if (caught.status === 403) return 'forbidden'
  if (caught.status === 404) return 'gone'
  if (caught.status >= 500 || caught.status === 0) return 'uncertain'
  return 'rejected'
}

/** A write the server refused because the Project or channel is read-only: the text typed stays on screen. */
export function readOnlyRefusal(caught: unknown): 'project' | 'channel' | null {
  if (!isApiError(caught) || caught.status !== 409) return null
  if (caught.code === 'project_archived') return 'project'
  if (caught.code === 'channel_read_only') return 'channel'
  return null
}

/** The `reason` a `channel_read_only` refusal names (`PROJECT`, `TEAM` or `CHANNEL`). */
export function readOnlyReason(caught: unknown): ReadOnlyBy | null {
  if (!isApiError(caught) || caught.code !== 'channel_read_only') return null
  const reason = (caught.details as { reason?: unknown } | undefined)?.reason
  const word = typeof reason === 'string' ? reason.toUpperCase() : ''
  return word === 'PROJECT' || word === 'TEAM' || word === 'CHANNEL' ? word : null
}
