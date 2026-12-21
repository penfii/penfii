import { queryOptions } from '@tanstack/react-query'
import { withSignal } from '@penfii/api-client'
import { api } from '../../api'

export type PurgeKind = 'PROJECT' | 'CHANNEL'

/** Keys of what the permanent deletion and the clean-up setting read (PFI-170, PFI-195). */
export const purgeKeys = {
  impact: (kind: PurgeKind, id: string) => ['space-purge-impact', kind, id] as const,
  settings: (workspaceId: string) => ['trash-settings', workspaceId] as const,
}

export const purgeQueries = {
  /** What a deletion would remove, read when its confirmation opens and never kept: the numbers are for this moment only. */
  impact: (kind: PurgeKind, id: string) =>
    queryOptions({ queryKey: purgeKeys.impact(kind, id), queryFn: ({ signal }) => withSignal(signal, () => api.getSpacePurgeImpact(kind, id)), retry: false, gcTime: 0, staleTime: 0 }),
  settings: (workspaceId: string) =>
    queryOptions({ queryKey: purgeKeys.settings(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getTrashSettings(workspaceId)), retry: false }),
}
