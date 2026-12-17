import { useQuery } from '@tanstack/react-query'
import type { ProjectBoard } from '@penfii/contracts'
import { useParams } from 'react-router'
import { queries } from '../../queries'
import { isArchived } from '../spaces/lifecycle'

/**
 * The Project's Board as the screens read it. An archived Project is read-only (PFI-156). The server now answers `canEdit`
 * and `canManageWorkflow` as false for an archived Project; this stays only as a safety net for the moment between the
 * Space learning of the archive (a live event) and the Board being read again. It reads the Space that the sidebar has
 * loaded already, so it costs no request, and it keeps this one place rather than a check at each button.
 */
export function useProjectBoard(projectId: string, options: { enabled?: boolean; refetchOnWindowFocus?: boolean } = {}) {
  const { workspaceId = '' } = useParams()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const archived = isArchived(space.data?.projects.find((project) => project.id === projectId))
  return useQuery({
    ...queries.projectBoard(projectId),
    ...options,
    // Changing the workflow is a write too (the server refuses it, but the screen does not offer it).
    select: (board: ProjectBoard): ProjectBoard => (archived && (board.canEdit || board.canManageWorkflow) ? { ...board, canEdit: false, canManageWorkflow: false } : board),
  })
}
