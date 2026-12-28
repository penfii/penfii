import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { RecentVisitKind } from '@penfii/contracts'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'

/**
 * Notes in the person's own history that this screen was really opened (PFI-149): once per open, after the target has
 * been read (`opened`), never for a search result, a preview or a prefetch, and never for a screen that failed to open.
 * Nothing waits for it and nothing shows its failure; the server ignores a repeat within a minute and writes nothing
 * while the person has stopped recording.
 */
export function useRecordVisit(workspaceId: string, kind: RecentVisitKind, targetId: string, opened: boolean) {
  const queryClient = useQueryClient()
  useEffect(() => {
    if (!opened || !workspaceId || !targetId) return
    let live = true
    void Promise.resolve()
      .then(() => api.recordRecentVisit(kind, targetId))
      // The list of visits (the page, the palette) reads again the next time it is shown.
      .then(() => { if (live) void queryClient.invalidateQueries({ queryKey: queryKeys.all.recentVisits(workspaceId) }) })
      .catch(() => undefined)
    return () => { live = false }
  }, [workspaceId, kind, targetId, opened, queryClient])
}
