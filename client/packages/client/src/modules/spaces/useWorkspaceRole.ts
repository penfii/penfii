import { useQuery } from '@tanstack/react-query'
import { queries } from '../../queries'

/** The signed-in person's role in this Workspace (OWNER, ADMIN or MEMBER) once the Workspace list has loaded. */
export function useWorkspaceRole(workspaceId: string): string | undefined {
  const workspaces = useQuery(queries.workspaces())
  return workspaces.data?.find((item) => item.id === workspaceId)?.role
}

/**
 * Whether the person runs at least one Project (a Project admin) or channel (its manager): the trash of Projects and channels
 * is then theirs to open, whatever their Workspace role. The server lists only what each person may restore.
 */
export function useManagesSpaces(workspaceId: string): boolean {
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  return Boolean(space.data?.projects.some((project) => project.canManage === true) || space.data?.channels.some((channel) => channel.role === 'MANAGER'))
}
