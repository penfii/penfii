import type { DocNode, Project } from '@penfii/contracts'

export type TreeNode = DocNode & { children: TreeNode[] }

/** Builds the forest from the flat list the server returns (already ordered by position). */
export function buildTree(nodes: readonly DocNode[]): TreeNode[] {
  const byId = new Map<string, TreeNode>()
  for (const node of nodes) byId.set(node.id, { ...node, children: [] })
  const roots: TreeNode[] = []
  for (const node of nodes) {
    const entry = byId.get(node.id)!
    const parent = node.parentId ? byId.get(node.parentId) : undefined
    // A page whose parent is not in the list is shown at the top: the server hides what the person
    // may not read and leaves no marker.
    if (parent) parent.children.push(entry)
    else roots.push(entry)
  }
  return roots
}

export function descendantIds(nodes: readonly DocNode[], id: string): Set<string> {
  const children = new Map<string, string[]>()
  for (const node of nodes) {
    if (!node.parentId) continue
    const list = children.get(node.parentId) ?? []
    list.push(node.id)
    children.set(node.parentId, list)
  }
  const out = new Set<string>()
  const stack = [id]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const child of children.get(current) ?? []) {
      if (!out.has(child)) {
        out.add(child)
        stack.push(child)
      }
    }
  }
  return out
}

/** A page may go under any page except itself and its own subpages. */
export function canMoveUnder(nodes: readonly DocNode[], id: string, parentId: string | null): boolean {
  if (parentId === null) return true
  if (parentId === id) return false
  return !descendantIds(nodes, id).has(parentId)
}

export type FlatRow = { node: TreeNode; depth: number; hasChildren: boolean; expanded: boolean }

export function flatten(roots: readonly TreeNode[], expanded: ReadonlySet<string>): FlatRow[] {
  const rows: FlatRow[] = []
  const walk = (list: readonly TreeNode[], depth: number) => {
    for (const node of list) {
      const open = expanded.has(node.id)
      rows.push({ node, depth, hasChildren: node.children.length > 0, expanded: open })
      if (open) walk(node.children, depth + 1)
    }
  }
  walk(roots, 0)
  return rows
}

export type DocGroup = {
  key: string
  projectId: string | null
  roots: TreeNode[]
  count: number
}

function countNodes(list: readonly TreeNode[]): number {
  return list.reduce((sum, node) => sum + 1 + countNodes(node.children), 0)
}

/**
 * Roots grouped by the project the page belongs to. `projectOrder` is participating projects
 * first, then the others. A project that has pages but is missing from that list follows them.
 * Pages with no project are last. A child stays in its parent's group.
 */
export function groupByProject(roots: readonly TreeNode[], projectOrder: readonly string[]): DocGroup[] {
  const known = new Set(projectOrder)
  const buckets = new Map<string, TreeNode[]>()
  const extraIds: string[] = []
  const extra = new Map<string, TreeNode[]>()
  const none: TreeNode[] = []
  for (const root of roots) {
    const projectId = root.projectId
    if (!projectId) {
      none.push(root)
      continue
    }
    const target = known.has(projectId) ? buckets : extra
    if (!known.has(projectId) && !extra.has(projectId)) extraIds.push(projectId)
    const list = target.get(projectId) ?? []
    list.push(root)
    target.set(projectId, list)
  }
  const groups: DocGroup[] = []
  const push = (key: string, projectId: string | null, list: TreeNode[]) => {
    if (list.length === 0) return
    groups.push({ key, projectId, roots: list, count: countNodes(list) })
  }
  for (const id of projectOrder) push(id, id, buckets.get(id) ?? [])
  for (const id of extraIds) push(id, id, extra.get(id) ?? [])
  push('none', null, none)
  return groups
}

/** At most this many empty Projects are offered as drop targets while a Doc is dragged; the rest are behind "More projects". */
export const EMPTY_DROP_LIMIT = 20

/**
 * The Projects a dragged Doc may be dropped into that have no group in the tree (no Doc the person sees): the person takes
 * part in them (the server's rule for moving a Doc into a Project) and they are not archived. The newest come first; the
 * Space has no activity time for a Project, so its creation stands in for it. `more` is true when some were left out.
 */
export function emptyDropProjects(projects: readonly Project[], groups: readonly DocGroup[], limit = EMPTY_DROP_LIMIT): { shown: Project[]; more: boolean } {
  const grouped = new Set(groups.map((group) => group.projectId))
  const candidates = projects
    .filter((project) => project.participating !== false && !project.archivedAt && !grouped.has(project.id))
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.name.localeCompare(b.name))
  return { shown: candidates.slice(0, limit), more: candidates.length > limit }
}

export function forestHas(roots: readonly TreeNode[], id: string): boolean {
  return findInForest(roots, id) !== null
}

export function findInForest(roots: readonly TreeNode[], id: string): TreeNode | null {
  for (const node of roots) {
    if (node.id === id) return node
    const child = findInForest(node.children, id)
    if (child) return child
  }
  return null
}

/** Pages whose title matches, plus the ancestors needed to keep them in the tree. */
export function matchingDocs(nodes: readonly DocNode[], query: string): DocNode[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...nodes]
  const keep = new Set<string>()
  for (const node of nodes) {
    if (!node.title.toLowerCase().includes(needle)) continue
    keep.add(node.id)
    for (const ancestor of ancestorIds(nodes, node.id)) keep.add(ancestor)
  }
  return nodes.filter((node) => keep.has(node.id))
}

export function expandAll(roots: readonly TreeNode[]): Set<string> {
  const ids = new Set<string>()
  const walk = (list: readonly TreeNode[]) => {
    for (const node of list) {
      ids.add(node.id)
      walk(node.children)
    }
  }
  walk(roots)
  return ids
}

/** Every ancestor of a page, so the tree can open the path to the selected page. */
export function ancestorIds(nodes: readonly DocNode[], id: string): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const out: string[] = []
  let current = byId.get(id)?.parentId ?? null
  while (current && !out.includes(current)) {
    out.push(current)
    current = byId.get(current)?.parentId ?? null
  }
  return out
}

/**
 * What deleting a page does, worked out from the tree the person can see: the server deletes the page and every page below it
 * that the person may manage, and keeps what they may not manage (with everything below it), moving it up to the deleted page's parent.
 * A page the person cannot read is not in `nodes`: it is never counted or named, and since managing implies reading it is always kept.
 * `nodes` must be the whole Workspace's tree: a Project's tree leaves out subpages that belong to other Projects.
 */
export type DeleteScope = {
  /** The page first, then its subpages that are deleted with it, in tree order. */
  deleted: DocNode[]
  /** Subpages kept because they cannot be managed, whose parent is deleted. */
  moved: DocNode[]
  /** Where the moved pages go: the deleted page's parent, or null for the top. */
  destination: DocNode | null
}

export function deleteScope(nodes: readonly DocNode[], id: string): DeleteScope | null {
  const target = nodes.find((node) => node.id === id)
  if (!target) return null
  const children = new Map<string, DocNode[]>()
  for (const node of nodes) {
    if (!node.parentId) continue
    children.set(node.parentId, [...(children.get(node.parentId) ?? []), node])
  }
  const deleted: DocNode[] = []
  const moved: DocNode[] = []
  const visit = (node: DocNode) => {
    deleted.push(node)
    for (const child of children.get(node.id) ?? []) {
      if (child.rights.manage) visit(child)
      else moved.push(child)
    }
  }
  visit(target)
  const destination = target.parentId ? (nodes.find((node) => node.id === target.parentId) ?? null) : null
  return { deleted, moved, destination }
}

/** Equal when the same pages are deleted and moved to the same place. */
export function scopeKey(scope: DeleteScope): string {
  return JSON.stringify([scope.deleted.map((node) => node.id).sort(), scope.moved.map((node) => node.id).sort(), scope.destination?.id ?? null])
}
