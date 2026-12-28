import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RecentVisitRetention } from '@penfii/contracts'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'

/** The person's recording choice for the Workspace, and the way to change it (the answer replaces what is cached, the list is read again). */
export function useRecentSettings(workspaceId: string) {
  const queryClient = useQueryClient()
  const settings = useQuery({ ...queries.recentVisitSettings(workspaceId), enabled: workspaceId.length > 0 })
  const change = useMutation({
    mutationFn: (body: { enabled?: boolean; retentionDays?: RecentVisitRetention }) => api.setRecentVisitSettings(workspaceId, body),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.recentVisitSettings(workspaceId), { enabled: next.enabled, retentionDays: next.retentionDays, count: next.count, maxCount: next.maxCount })
      void queryClient.invalidateQueries({ queryKey: queryKeys.all.recentVisits(workspaceId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.all.docRecent(workspaceId) })
    },
  })
  return { settings, change }
}
