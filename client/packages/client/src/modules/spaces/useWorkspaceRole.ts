import { useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'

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
  const running = Boolean(space.data?.projects.some((project) => project.canManage === true) || space.data?.channels.some((channel) => channel.role === 'MANAGER'))
  // What is in the trash is not in the Space list: a person whose only Project (or channel) is there still has a trash to open
  // (the link of "This Project is in the trash" leads to it). The server lists only what the person may restore, so an
  // answer with items says so. It is read only when the Space list shows nothing they run.
  const held = useQuery({ ...queries.spaceTrash(workspaceId), enabled: workspaceId.length > 0 && space.isSuccess && !running })
  return running || (held.data?.length ?? 0) > 0
}
