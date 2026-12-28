import type { TreeNode } from './treeModel'

/**
 * How much of a long Doc list is drawn (PFI-228): each list of siblings shows its first TREE_STEP pages and more on
 * request, so opening a branch never takes a row away elsewhere. While searching, when every branch is open, the limit is
 * on all the results together. The pages in `must` (the open one, its parents, the focused row) are always drawn.
 */
export const TREE_STEP = 200
export const SEARCH_LIST = 'search'

/** The pages that are not drawn, with everything under them. */
export function hiddenPages(lists: ReadonlyArray<{ key: string; nodes: readonly TreeNode[] }>, open: ReadonlySet<string>, limitOf: (key: string) => number, must: ReadonlySet<string>, searching: boolean): Set<string> {
  const hidden = new Set<string>()
  let drawn = 0
  const walk = (nodes: readonly TreeNode[], key: string, under: boolean) => {
    nodes.forEach((node, at) => {
      const over = searching ? drawn >= limitOf(SEARCH_LIST) : at >= limitOf(key)
      const gone = under || (over && !must.has(node.id))
      if (gone) hidden.add(node.id)
      else drawn += 1
      if (open.has(node.id)) walk(node.children, node.id, gone)
    })
  }
  for (const list of lists) walk(list.nodes, list.key, false)
  return hidden
}
