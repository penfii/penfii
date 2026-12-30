import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { DocVisibility } from '@penfii/contracts'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { startScope, type ShareScope } from './ShareScopePicker'

const shareFields = (scope: ShareScope) => ({ visibility: scope.visibility, scopeProjectId: scope.projectId, scopeTeamId: scope.teamId })

export function useDocTree(workspaceId: string, projectId?: string | null) {
  return useQuery(queries.docTree(workspaceId, projectId))
}

/** Commands that change the tree; each one refreshes every tree on screen. */
export function useDocTreeCommands(workspaceId: string) {
  const queryClient = useQueryClient()
  // A starred page is named in Saved too: its title and place come from the same server read.
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.favorites(workspaceId) }),
  ])
  return {
    create: useMutation({
      mutationFn: ({ key, ...input }: { key?: string; title: string; parentId?: string | null; projectId?: string | null; visibility?: DocVisibility; scopeProjectId?: string | null; scopeTeamId?: string | null; templateId?: string }) =>
        // A caller that names no sharing gets the place's (M42); the server's own default is unchanged.
        api.createDoc(workspaceId, { ...shareFields(startScope(input.projectId ?? null)), ...input }, key),
      onSuccess: refresh,
    }),
    rename: useMutation({
      mutationFn: ({ id, title }: { id: string; title: string }) => api.updateDoc(id, { title }),
      onSuccess: async (page) => {
        queryClient.setQueryData(queryKeys.doc(page.id), page)
        await refresh()
      },
    }),
    move: useMutation({
      mutationFn: ({ id, parentId, beforeId, projectId }: { id: string; parentId: string | null; beforeId?: string | null; projectId?: string | null }) =>
        api.moveDoc(id, { parentId, beforeId, ...(projectId !== undefined ? { projectId } : {}) }),
      // A page can leave its Project: the shortcuts, key docs and home lists name it too.
      onSuccess: async () => {
        await refresh()
        await queryClient.invalidateQueries({ queryKey: queryKeys.all.docHome(workspaceId) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.all.projectPinsAll })
      },
    }),
  }
}

export function ruleCode(error: unknown): string | null {
  return isApiError(error) && error.status === 422 ? error.code : null
}
