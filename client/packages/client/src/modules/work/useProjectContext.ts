import { useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'
import type { ProjectContext } from './projectContext'
import { useProjectBoard } from './useProjectBoard'

/** The Board and option lists (labels, members, types) of a Project, shared by every panel. */
export function useProjectContext(projectId: string) {
  const enabled = projectId.length > 0
  const board = useProjectBoard(projectId, { enabled })
  const labels = useQuery({ ...queries.projectLabels(projectId), enabled })
  const members = useQuery({ ...queries.projectMembers(projectId), enabled })
  const types = useQuery({ ...queries.projectTypes(projectId), enabled })
  const planning = useQuery({ ...queries.projectPlanning(projectId), enabled })
  const context: ProjectContext | undefined = board.data
    ? { board: board.data, labels: labels.data ?? [], members: members.data ?? [], types: types.data ?? [], planning: planning.data }
    : undefined
  /** The option lists have answered (or failed): a form that checks saved ids against them may now do so. */
  const ready = !labels.isPending && !members.isPending && !types.isPending
  return { board, context, ready }
}
