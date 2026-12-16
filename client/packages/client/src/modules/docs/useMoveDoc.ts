import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import type { DocNode } from '@penfii/contracts'
import { api } from '../../api'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../queryKeys'
import { forgetOwnMove, noteOwnMove } from './ownMoves'
import { descendantIds } from './treeModel'
import { useDocTreeCommands } from './useDocs'

export type MoveHow = { rescope?: boolean; announce?: boolean }

/**
 * Moves a page, from the tree or from the page's own menu (PR-25). Resolves false when the page would stay where it is,
 * true after the move; a refusal is thrown for the caller to explain. With `rescope`, the page and its sub-pages that
 * were shared with the old Project are shared with the new one; with `announce`, a notice offers to open it there.
 */
export function useMoveDoc(workspaceId: string) {
  const { t } = useI18n()
  const commands = useDocTreeCommands(workspaceId)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  return async function move(nodes: readonly DocNode[], id: string, parentId: string | null, project?: string | null, how: MoveHow = {}): Promise<boolean> {
    const page = nodes.find((node) => node.id === id)
    const placeOf = (node: Pick<DocNode, 'projectId' | 'parentId'>) => `${node.projectId ?? ''}/${node.parentId ?? ''}`
    const sameParent = page !== undefined && (page.parentId ?? null) === parentId
    const projectChanges = page !== undefined && project !== undefined && project !== (page.projectId ?? null)
    // A drop that leaves the page where it is (its own parent or Project heading, already last there) is no move at all.
    if (page && sameParent && !projectChanges && !nodes.some((node) => node.id !== id && (node.parentId ?? null) === parentId && node.position > page.position)) return false
    // Noted before the request: the open page may hear of the move (live) before the answer arrives here. Only pages
    // whose place (project, parent) changes are noted: a note for a page that stays would later hide someone else's
    // move of it. The sub-pages keep their parent, so they change place only with the project.
    const before = new Map<string, string>()
    for (const node of nodes) before.set(node.id, placeOf(node))
    const moving = sameParent && !projectChanges ? [] : [id, ...(projectChanges ? descendantIds(nodes, id) : [])]
    noteOwnMove(moving)
    try {
      await commands.move.mutateAsync({ id, parentId, ...(project !== undefined ? { projectId: project } : {}) })
    } catch (error) {
      forgetOwnMove(moving)
      throw error
    }
    // The trees have been read again: a page still in its old place did not move (the server kept it), so its note goes.
    const after = new Map<string, string>()
    for (const [, list] of queryClient.getQueriesData<DocNode[]>({ queryKey: queryKeys.all.docTree(workspaceId) })) {
      for (const node of list ?? []) after.set(node.id, placeOf(node))
    }
    forgetOwnMove(moving.filter((moved) => after.has(moved) && after.get(moved) === before.get(moved)))
    if (how.rescope && project) {
      const shared = [id, ...descendantIds(nodes, id)].filter((pageId) => {
        const item = nodes.find((n) => n.id === pageId)
        return item?.visibility === 'PROJECT' && item.rights.manage
      })
      for (const pageId of shared) await api.setDocVisibility(pageId, 'PROJECT', { scopeProjectId: project })
      await queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) })
    }
    if (how.announce) {
      const target = project !== undefined ? project : (page?.projectId ?? null)
      const where = target ? `/w/${workspaceId}/projects/${target}/docs?doc=${id}` : `/w/${workspaceId}/docs?doc=${id}`
      notify({ message: t('docs.move.done'), action: { label: t('docs.move.openThere'), run: () => { void navigate(where) } } })
    }
    return true
  }
}
