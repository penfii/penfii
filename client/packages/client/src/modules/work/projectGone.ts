import { useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { queryKeys } from '../../data/queryKeys'
import { refreshProject, refreshProjectTickets } from './refresh'

/**
 * A Project whose live feed ended with "not found" (PFI-178): another session moved it to the trash, or this person lost it.
 * The Space is what says which, and a screen must not ask the Project's own reads first: each of them answers "not found",
 * and the console fills with errors for a change that is expected. So the Project is marked gone at once (its screen shows the
 * unavailable state and no tabs, which stops its reads), what is in flight is cancelled, the Space is read, and only a Project the
 * Space still lists is read again. The restore barrier (`projectRestore`) is not touched: a restore reads through it as before.
 */
const gone = new Map<string, number>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export function markProjectGone(projectId: string): void {
  gone.set(projectId, Date.now())
  emit()
}

export function clearProjectGone(projectId: string): void {
  if (gone.delete(projectId)) emit()
}

/** When the Project was marked gone, or `undefined`. */
export function useProjectGoneAt(projectId: string): number | undefined {
  return useSyncExternalStore(subscribe, () => gone.get(projectId), () => undefined)
}

/** What the Project's own screens read; every one answers "not found" once the Project is in the trash. */
function projectReadKeys(projectId: string): Array<readonly unknown[]> {
  return [
    queryKeys.projectBoard(projectId),
    queryKeys.projectPlanning(projectId),
    queryKeys.projectSchedule(projectId),
    queryKeys.projectCalendar(projectId),
    queryKeys.projectWorkflow(projectId),
    queryKeys.projectStatusSummary(projectId),
    queryKeys.projectVelocity(projectId),
    queryKeys.projectLabels(projectId),
    queryKeys.projectMembers(projectId),
    queryKeys.projectTypes(projectId),
    queryKeys.projectTrash(projectId),
    queryKeys.projectArchive(projectId),
    queryKeys.projectViews(projectId),
  ]
}

/** Whether a Space read held in the cache lists the Project; `null` when no Space has been read (nothing to go by). */
function listed(queryClient: QueryClient, projectId: string): boolean | null {
  const spaces = queryClient.getQueriesData<{ projects?: Array<{ id: string }> }>({ queryKey: queryKeys.all.space })
    .map(([, data]) => data?.projects)
    .filter((projects): projects is Array<{ id: string }> => Array.isArray(projects))
  if (spaces.length === 0) return null
  return spaces.some((projects) => projects.some((project) => project.id === projectId))
}

/**
 * What the Project's live feed ending means. Anything but "not found" (the person lost access, 401/403) is read again as
 * before. For "not found" the order is: mark it gone, cancel the reads in flight, read the Space, then read the Project again
 * only if the Space still lists it; otherwise its reads are only marked old, for the day it is restored.
 */
export async function settleProjectStop(queryClient: QueryClient, projectId: string, status: number): Promise<void> {
  if (status !== 404) {
    await refreshProject(queryClient, projectId)
    return
  }
  markProjectGone(projectId)
  const keys = projectReadKeys(projectId)
  await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey }, { revert: true, silent: true })))
  await queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
  if (listed(queryClient, projectId) === false) {
    await Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey, refetchType: 'none' })))
    // A Ticket of it that is open on another screen (My Work, a search result) is read again and finds out, as it always did.
    await refreshProjectTickets(queryClient, projectId)
    return
  }
  clearProjectGone(projectId)
  await refreshProject(queryClient, projectId)
}
