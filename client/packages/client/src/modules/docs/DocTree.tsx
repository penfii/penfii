import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type KeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { useKeepRowFocus } from '../work/useKeepRowFocus'
import { Link } from 'react-router'
import type { DocNode } from '@penfii/contracts'
import { queries } from '../../data/queries'
import { DeleteDocDialog, type Deleted } from './DeleteDocDialog'
import { MoveDocDialog } from './MoveDocDialog'
import { NewDocDialog } from './NewDocDialog'
import './knowledge.css'
import { startScope, type ShareScope } from './ShareScopePicker'
import { useI18n } from '../../i18n/I18nProvider'
import { ancestorIds, buildTree, emptyDropProjects, expandAll, findInForest, flatten, forestHas, groupByProject, matchingDocs, type TreeNode } from './treeModel'
import { SEARCH_LIST, TREE_STEP, hiddenPages } from './treeCap'
import { ruleCode, useDocTree, useDocTreeCommands } from './useDocs'
import { useMoveDoc, type MoveHow } from './useMoveDoc'
import { useSession } from '../identity/useSession'
import { ActionMenu } from '../../design/ActionMenu'
import { FavoriteButton } from '../personal/SavedButtons'
import { SidebarSection } from '../../shell/nav/SidebarSection'
import { navFoldKey } from '../../shell/layoutPrefs'
import { CountedInput } from '../../ui/countedInput'
import { DOC_TITLE_MAX } from '../../ui/fieldLimits'
import { shortLength } from '../../ui/shortCount'
import { QueryError, lostRead } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

/**
 * Shortcuts to the starred pages of this tree, in the person's Saved order. Only pages this very tree
 * shows count (the global tree: every readable page; a Project's: the pages of that Project), and they
 * are named as the tree names them, so a move, a rename or a lost share changes both at once. A
 * shortcut opens the page the way its row does, so a page with unsaved edits still asks first.
 */
function FavoriteDocs({ workspaceId, projectId, nodes, selectedId, onSelect, foldSection }: { workspaceId: string; projectId: string | null; nodes: DocNode[]; selectedId: string | null; onSelect: (id: string) => void; foldSection?: string }) {
  const { t } = useI18n()
  const favorites = useQuery({ ...queries.favorites(workspaceId), enabled: workspaceId.length > 0 })
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const pages = (favorites.data ?? [])
    .filter((item) => item.kind === 'DOC' && (!projectId || item.projectId === projectId))
    .map((item) => byId.get(item.targetId))
    .filter((node): node is DocNode => node !== undefined)
  if (pages.length === 0) return null
  const list = (
    <ul>
      {pages.map((node) => (
        <li key={node.id} className={node.id === selectedId ? 'doc-favorite is-selected' : 'doc-favorite'}>
          <button type="button" className="doc-favorite-open" aria-current={node.id === selectedId ? 'page' : undefined} title={node.title || t('docs.untitled')} onClick={() => onSelect(node.id)}>
            <span className="nav-name">{node.title || t('docs.untitled')}</span>
          </button>
          <FavoriteButton workspaceId={workspaceId} kind="DOC" targetId={node.id} label={node.title || t('docs.untitled')} className="doc-tree-favorite" />
        </li>
      ))}
    </ul>
  )
  // In a sidebar the shortcuts are a section like the others (PFI-155): its own header, folded as the person left it.
  if (foldSection) {
    const open = pages.find((node) => node.id === selectedId)
    return (
      <SidebarSection
        foldKey={navFoldKey(workspaceId, foldSection)}
        title={t('saved.tab.favorites')}
        className="doc-favorites"
        current={open ? <button type="button" className="doc-favorite-open tree-link" aria-current="page" title={open.title || t('docs.untitled')} onClick={() => onSelect(open.id)}><span className="nav-name">{open.title || t('docs.untitled')}</span></button> : undefined}
      >
        {list}
      </SidebarSection>
    )
  }
  return (
    <section className="doc-favorites" aria-label={t('saved.tab.favorites')}>
      <h3 className="doc-favorites-head">{t('saved.tab.favorites')}</h3>
      {list}
    </section>
  )
}

const expandedKey = (workspaceId: string, projectId?: string | null) => `penfii.docTree.expanded.${workspaceId}.${projectId ?? 'all'}`

function readExpanded(workspaceId: string, projectId?: string | null): Set<string> {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(expandedKey(workspaceId, projectId)) ?? '[]')
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

function writeExpanded(workspaceId: string, projectId: string | null | undefined, ids: ReadonlySet<string>) {
  try {
    sessionStorage.setItem(expandedKey(workspaceId, projectId), JSON.stringify([...ids]))
  } catch {
    // Storage full or blocked: the tree still works, it only forgets.
  }
}

function readCaps(key: string): Record<string, number> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? '{}')
    return value !== null && typeof value === 'object' ? (value as Record<string, number>) : {}
  } catch {
    return {}
  }
}

function readCollapsedGroups(workspaceId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`penfii.docGroups.collapsed.${workspaceId}`)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

/**
 * The page tree, as a disclosure list for navigation: each page is a link (Enter opens it), a parent has an expand button, F2 renames, Delete asks to
 * delete. Dragging a page onto another moves it under that page; the same move is available from the
 * row's menu for people who do not drag. A move that would put a page under itself is refused by the
 * server and said so here.
 */
const TREE_HELP_KEY = 'penfii.docs.treeHelp.seen'

function treeHelpSeen(userId: string | undefined): boolean {
  try {
    return userId !== undefined && localStorage.getItem(`${TREE_HELP_KEY}:${userId}`) === '1'
  } catch {
    return false
  }
}

/**
 * How the all-Docs tree is organised (M32): a page holds sub-pages, and there are no folders apart from that. It is
 * part of the empty state; once there are pages it is shown until the person dismisses it, once per person.
 */
function TreeHelp({ empty }: { empty: boolean }) {
  const { t } = useI18n()
  const userId = useSession().data?.id
  const [seen, setSeen] = useState(() => treeHelpSeen(userId))
  useEffect(() => setSeen(treeHelpSeen(userId)), [userId])
  if (!empty && (seen || userId === undefined)) return null
  return (
    <div className="doc-tree-help" role="note" aria-label={t('docs.tree.help.title')}>
      <p>{t('docs.tree.help.body')}</p>
      {empty ? null : (
        <button
          type="button"
          className="link-button"
          onClick={() => {
            try { localStorage.setItem(`${TREE_HELP_KEY}:${userId}`, '1') } catch { /* private window: shown again next time */ }
            setSeen(true)
          }}
        >
          {t('docs.tree.help.dismiss')}
        </button>
      )}
    </div>
  )
}

/** A title that can take more than two lines is held to two; a short one is not wrapped, a list of pages is long (PFI-353). */
const twoLines = (title: string, content: ReactNode) => (title.length > 24 ? <span className="doc-tree-name">{content}</span> : content)

export function DocTree({
  workspaceId,
  projectId,
  selectedId,
  onSelect,
  onDraft,
  onGone,
  sidebar,
}: {
  workspaceId: string
  projectId?: string | null
  selectedId: string | null
  /** `edit` asks the page to open in the editor (a page that was just created). */
  onSelect: (id: string | null, options?: { edit?: boolean }) => void
  /** Opens an unsaved draft instead of asking for a title up front. The parent is where it will be filed. */
  onDraft?: (parentId: string | null) => void
  /** Called after a page the person is looking at was deleted. */
  onGone?: () => void
  /**
   * The tree as the sidebar shows it (PFI-155): its pages are a section with the shared header (fold, "+" to add a page, the page
   * being looked at when the section is folded), the shortcuts are a section too, a "Doc home" row leads the list and the big "New doc"
   * button is gone. `fold` names the section's fold state; `title` is its label; `homeCurrent` marks the Doc home row as the page the person is on. Without this the tree is the plain list.
   */
  sidebar?: { fold: string; title: string; homeCurrent: boolean }
}) {
  const { t, locale, num } = useI18n()
  const tree = useDocTree(workspaceId, projectId)
  const commands = useDocTreeCommands(workspaceId)
  const move = useMoveDoc(workspaceId)
  // A list read again while someone uses it (PFI-276): a drag keeps the tree it started in until it is dropped or let go,
  // and a row whose name is being typed stays until it is saved or given up, unless the page is no longer the person's.
  const [atDrag, setAtDrag] = useState<DocNode[] | null>(null)
  const [renamed, setRenamed] = useState<DocNode | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  // The Doc being dragged: while it is, the empty Projects it may go into are shown as drop targets.
  const [dragging, setDragging] = useState<DocNode | null>(null)
  const closed = isApiError(tree.error) && (tree.error.status === 403 || tree.error.status === 404)
  const read = useMemo<DocNode[]>(() => (closed ? [] : tree.data ?? []), [closed, tree.data])
  const leftWhileRenaming = renaming !== null && renamed?.id === renaming && tree.data !== undefined && !read.some((node) => node.id === renaming)
  const nodes = useMemo<DocNode[]>(() => {
    if (dragging && atDrag) return atDrag
    return leftWhileRenaming && renamed ? [...read, renamed] : read
  }, [atDrag, dragging, leftWhileRenaming, read, renamed])
  useEffect(() => {
    if (!leftWhileRenaming || renaming === null) return
    api.getDoc(renaming).catch((error: unknown) => {
      if (isApiError(error) && (error.status === 403 || error.status === 404)) setRenaming(null)
    })
  }, [leftWhileRenaming, renaming])
  useKeepRowFocus('[id^="doc-row-"]')
  const [query, setQuery] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => readCollapsedGroups(workspaceId))
  const shown = useMemo(() => matchingDocs(nodes, query), [nodes, query])
  const roots = useMemo(() => buildTree(shown), [shown])
  const space = useQuery({ ...queries.space(workspaceId), enabled: !projectId })
  const searching = query.trim().length > 0
  // A page that was just created or opened from elsewhere may be out of sight in a long list.
  // Once for each page opened: a read again must not pull someone who is looking elsewhere in the list back to it.
  const scrolledTo = useRef<string | null>(null)
  useEffect(() => {
    if (!selectedId) return
    const link = document.querySelector('.doc-tree a[aria-current="page"]')
    if (!link || scrolledTo.current === selectedId) return
    scrolledTo.current = selectedId
    link.scrollIntoView?.({ block: 'nearest' })
  })
  // The page being looked at (a new one, say) may not match the search: say so and let the person choose to clear it; the search is never cleared for them.
  const hiddenOpen = searching && selectedId ? nodes.find((node) => node.id === selectedId && !shown.some((item) => item.id === node.id)) : undefined
  // The pages opened in the tree stay open when the tree comes back (another screen, a reload of the tab) (PR-24).
  const [expanded, setExpanded] = useState<Set<string>>(() => readExpanded(workspaceId, projectId))
  useEffect(() => { writeExpanded(workspaceId, projectId, expanded) }, [workspaceId, projectId, expanded])
  const [renameText, setRenameText] = useState('')
  const [confirm, setConfirm] = useState<DocNode | null>(null)
  // Where the rows were when Delete was asked: after the delete, focus goes to the next row that is still there (else the one before, else New).
  const trail = useRef<{ ids: string[]; index: number }>({ ids: [], index: -1 })
  const [focusAfter, setFocusAfter] = useState<string | null>(null)
  const newRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [moving, setMoving] = useState<DocNode | null>(null)
  const [dropOn, setDropOn] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [focused, setFocused] = useState<string | null>(null)
  // A new page asks for its title first: `parent` is where it will go.
  const [creating, setCreating] = useState<{ parentId: string | null } | null>(null)

  // The path to the selected page is always open.
  useEffect(() => {
    if (!selectedId) return
    const path = ancestorIds(nodes, selectedId)
    if (path.length === 0) return
    setExpanded((current) => {
      if (path.every((id) => current.has(id))) return current
      return new Set([...current, ...path])
    })
  }, [selectedId, nodes])

  const groups = useMemo(() => {
    if (projectId) return null
    const projects = space.data?.projects ?? []
    const order = [
      ...projects.filter((project) => project.participating !== false).map((project) => project.id),
      ...projects.filter((project) => project.participating === false).map((project) => project.id),
    ]
    return groupByProject(roots, order)
  }, [projectId, roots, space.data])
  const emptyDrop = useMemo(
    () => (groups && dragging ? emptyDropProjects(space.data?.projects ?? [], groups) : null),
    [dragging, groups, space.data],
  )
  const allRows = useMemo(() => {
    if (!groups) return flatten(roots, expanded)
    const openIds = searching ? expandAll(roots) : expanded
    return groups.flatMap((group) => {
      const closed = !searching && collapsedGroups.has(group.key)
      if (!closed) return flatten(group.roots, openIds)
      if (!selectedId || !forestHas(group.roots, selectedId)) return []
      const node = findInForest(group.roots, selectedId)
      if (!node) return []
      return [{ node, depth: 0, hasChildren: node.children.length > 0, expanded: false }]
    })
  }, [collapsedGroups, expanded, groups, roots, searching, selectedId])
  // How many pages of each list are drawn (PFI-228), kept like the open branches.
  const capsKey = `penfii.docTree.caps.${workspaceId}.${projectId ?? 'all'}`
  const [caps, setCaps] = useState<Record<string, number>>(() => readCaps(capsKey))
  useEffect(() => { try { sessionStorage.setItem(capsKey, JSON.stringify(caps)) } catch { /* shows the first pages again */ } }, [capsKey, caps])
  const limitOf = useCallback((key: string) => caps[key] ?? TREE_STEP, [caps])
  const hidden = useMemo(() => {
    const must = new Set<string>(selectedId ? [selectedId, ...ancestorIds(nodes, selectedId)] : [])
    if (focused) must.add(focused)
    if (renaming) must.add(renaming)
    const lists = groups ? groups.map((group) => ({ key: `group:${group.key}`, nodes: group.roots })) : [{ key: 'root', nodes: roots }]
    return hiddenPages(lists, searching ? expandAll(roots) : expanded, limitOf, must, searching)
  }, [expanded, focused, groups, limitOf, nodes, renaming, roots, searching, selectedId])
  const rows = useMemo(() => allRows.filter((row) => !hidden.has(row.node.id)), [allRows, hidden])
  useEffect(() => {
    localStorage.setItem(`penfii.docGroups.collapsed.${workspaceId}`, JSON.stringify([...collapsedGroups]))
  }, [collapsedGroups, workspaceId])

  function explain(error: unknown) {
    const code = ruleCode(error)
    if (code === 'doc_cycle') setMessage(t('docs.tree.cycle'))
    else if (code === 'doc_parent_invalid') setMessage(t('docs.tree.parentInvalid'))
    else setMessage(t(noAnswer(error) ? 'lost.done' : 'docs.tree.error'))
  }

  async function addPage(title: string, scope: ShareScope, placeProjectId: string | null, key: string) {
    if (!creating) return
    const { parentId } = creating
    setMessage(null)
    try {
      const page = await commands.create.mutateAsync({ key, title, parentId, projectId: parentId ? null : placeProjectId, visibility: scope.visibility, scopeProjectId: scope.projectId, scopeTeamId: scope.teamId })
      if (parentId) setExpanded((current) => new Set(current).add(parentId))
      setCreating(null)
      onSelect(page.id, { edit: true })
    } catch (error) {
      if (ruleCode(error)) {
        setCreating(null)
        explain(error)
      } else throw error
    }
  }

  async function moveTo(id: string, parentId: string | null, project?: string | null, how: MoveHow = {}) {
    setMessage(null)
    try {
      if ((await move(nodes, id, parentId, project, how)) && parentId) setExpanded((current) => new Set(current).add(parentId))
    } catch (error) {
      explain(error)
    }
  }

  async function commitRename(id: string) {
    const title = renameText.trim()
    // Over the limit the box stays, with its count; Escape gives the old name back.
    if (shortLength(title) > DOC_TITLE_MAX) return
    setRenaming(null)
    const current = nodes.find((n) => n.id === id)
    // A page always has a title: an emptied name is not sent.
    if (!current || !title || title === current.title) return
    try {
      await commands.rename.mutateAsync({ id, title })
    } catch (error) {
      explain(error)
    }
  }

  function askDelete(node: DocNode) {
    trail.current = { ids: rows.map((row) => row.node.id), index: rows.findIndex((row) => row.node.id === node.id) }
    setConfirm(node)
  }

  function deleted(node: DocNode, result: Deleted | null) {
    setConfirm(null)
    const gone = result?.removedIds ?? new Set([node.id])
    const { ids, index } = trail.current
    const next = [...ids.slice(index + 1), ...ids.slice(0, Math.max(index, 0)).reverse()].find((id) => !gone.has(id) && id !== node.id)
    setFocusAfter(next ?? '')
    const looking = selectedId !== null && (gone.has(selectedId) || selectedId === node.id || (result === null && ancestorIds(nodes, selectedId).includes(node.id)))
    if (looking) {
      onSelect(null)
      onGone?.()
    }
  }

  // Focus follows a delete to the next row (after the dialog has given focus back to where it came from).
  useEffect(() => {
    if (focusAfter === null) return
    const timer = setTimeout(() => {
      const row = focusAfter ? document.getElementById(`doc-row-${focusAfter}`) : null
      if (row) {
        setFocused(focusAfter)
        row.focus()
      } else (newRef.current ?? searchRef.current)?.focus()
      setFocusAfter(null)
    }, 50)
    return () => clearTimeout(timer)
  }, [focusAfter])

  function onKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (renaming) return
    const index = rows.findIndex((r) => r.node.id === (focused ?? selectedId))
    const row = rows[index] ?? rows[0]
    if (!row) return
    switch (event.key) {
      case 'F2':
        event.preventDefault()
        if (!row.node.rights.edit) break
        setRenaming(row.node.id)
        setRenamed(row.node)
        setRenameText(row.node.title)
        break
      case 'Delete':
        event.preventDefault()
        if (row.node.rights.manage) askDelete(row.node)
        break
      default:
    }
  }

  // In the sidebar the section says it itself (loading, or the failure with a retry), and the other sections keep working.
  if (!sidebar && tree.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (!sidebar && lostRead(tree)) return <QueryError query={tree} message={t('docs.tree.loadError')} compact />

  /** The pages whose children are shown: all of them while searching a grouped list, else the ones that were opened. */
  const openIds = groups && searching ? expandAll(roots) : expanded
  /** The address of a page, for a click that opens it somewhere else (a new tab) and for the keyboard's Enter on the link. */
  const docHref = (id: string) => (projectId ? `/w/${workspaceId}/projects/${projectId}/docs?doc=${id}` : `/w/${workspaceId}/docs?doc=${id}`)

  /** One page's row: the expand button, the link, the favourite and the actions beside it. */
  function renderRow(node: TreeNode, depth: number, hasChildren: boolean, open: boolean, childListId: string) {
    const selected = node.id === selectedId
    return (
      <div
        className={['doc-tree-row', selected ? 'is-selected' : '', dropOn === node.id ? 'is-drop' : ''].filter(Boolean).join(' ')}
        style={{ paddingLeft: 4 + Math.min(depth, 3) * 14 }}
        draggable={renaming !== node.id && node.rights.edit}
        onDragStart={(event) => {
          event.dataTransfer.setData('text/x-penfii-doc', node.id)
          // After the drag has started: changing the list inside dragstart can cancel the drag in some browsers.
          window.setTimeout(() => {
            setAtDrag(nodes)
            setDragging(node)
          }, 0)
        }}
        onDragEnd={() => {
          setDragging(null)
          setDropOn(null)
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('text/x-penfii-doc')) {
            event.preventDefault()
            setDropOn(node.id)
          }
        }}
        onDragLeave={() => setDropOn((current) => (current === node.id ? null : current))}
        onDrop={(event) => {
          event.preventDefault()
          setDropOn(null)
          setDragging(null)
          const id = event.dataTransfer.getData('text/x-penfii-doc')
          if (!id || id === node.id || !node.rights.edit) return
          const dragged = nodes.find((n) => n.id === id)
          // A page dropped on a page of another Project takes that Project (the server checks and applies it in one step).
          void moveTo(id, node.id, dragged && dragged.projectId !== node.projectId ? node.projectId : undefined)
        }}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-label={`${open ? t('docs.tree.collapse') : t('docs.tree.expand')}: ${node.title || t('docs.untitled')}`}
            aria-expanded={open}
            aria-controls={childListId}
            onClick={() =>
              setExpanded((current) => {
                const next = new Set(current)
                if (next.has(node.id)) next.delete(node.id)
                else next.add(node.id)
                return next
              })
            }
          >
            {open ? '▾' : '▸'}
          </button>
        ) : (
          <span aria-hidden="true" style={{ width: 22 }} />
        )}
        {renaming === node.id ? (
          <CountedInput
            autoFocus
            limit={DOC_TITLE_MAX}
            aria-label={t('docs.tree.rename')}
            value={renameText}
            onChange={(event) => setRenameText(event.target.value)}
            onBlur={() => void commitRename(node.id)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') void commitRename(node.id)
              if (event.key === 'Escape') setRenaming(null)
            }}
          />
        ) : (
          <a
            id={`doc-row-${node.id}`}
            href={docHref(node.id)}
            aria-current={selected ? 'page' : undefined}
            // A link is draggable by itself; the row is what is dragged (to move the page), so the link is not.
            draggable={false}
            className="doc-tree-open"
            title={node.title || t('docs.untitled')}
            onFocus={() => setFocused(node.id)}
            onClick={(event) => {
              // A modified click (a new tab, a new window) is the browser's; a plain one opens the page here.
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              onSelect(node.id)
            }}
            onDoubleClick={() => {
              if (!node.rights.edit) return
              setRenaming(node.id)
              setRenamed(node)
              setRenameText(node.title)
            }}
          >
            {twoLines(node.title, <>
              {node.visibility === 'RESTRICTED' ? <span aria-label={t('docs.restricted')} role="img">🔒 </span> : null}
              {node.visibility === 'PROJECT' ? <span aria-label={t('docs.scope.project')} role="img">👥 </span> : null}
              {node.title || t('docs.untitled')}
            </>)}
          </a>
        )}
        <FavoriteButton workspaceId={workspaceId} kind="DOC" targetId={node.id} label={node.title || t('docs.untitled')} className="doc-tree-favorite" />
        {/* One button for the row's actions: several lay over the name, and a click on it could start a subpage. */}
        <span className="doc-tree-actions">
          <ActionMenu
            label={`${t('docs.more')}: ${node.title || t('docs.untitled')}`}
            items={[
              ...(node.rights.edit
                ? [
                    { key: 'add', label: t('docs.tree.addChild'), onSelect: () => (onDraft ? onDraft(node.id) : setCreating({ parentId: node.id })) },
                    { key: 'move', label: t('docs.tree.move'), onSelect: () => setMoving(node) },
                  ]
                : []),
              ...(node.rights.manage ? [{ key: 'trash', label: t('docs.del.treeLabel'), danger: true, onSelect: () => askDelete(node) }] : []),
            ]}
          />
        </span>
      </div>
    )
  }

  /** Pages as list items; the children of an open page are a list inside its item (the disclosure pattern for navigation). */
  function renderNodes(list: readonly TreeNode[], depth: number, open: ReadonlySet<string>, listKey: string): ReactNode[] {
    // While searching the limit is on all the results together, and its button stands at the end of the tree.
    const limit = searching ? list.length : limitOf(listKey)
    const shown = list.filter((node) => !hidden.has(node.id)).length
    const item = (node: TreeNode, at: number) => {
      const hasChildren = node.children.length > 0
      const isOpen = hasChildren && open.has(node.id)
      const childListId = `doc-children-${node.id}`
      return (
        <li key={node.id}>
          {at >= limit && node.id === selectedId ? (
            <div className="doc-tree-apart">
              <span className="hint">{t('docs.tree.place', { n: (at + 1).toLocaleString(locale), total: list.length.toLocaleString(locale) })}</span>
              <button type="button" className="link-button" onClick={() => setCaps((current) => ({ ...current, [listKey]: at + 1 }))}>{t('docs.tree.upTo')}</button>
            </div>
          ) : null}
          {renderRow(node, depth, hasChildren, isOpen, childListId)}
          {isOpen ? <ul id={childListId}>{renderNodes(node.children, depth + 1, open, node.id)}</ul> : null}
        </li>
      )
    }
    const head: ReactNode[] = []
    const apart: ReactNode[] = []
    list.forEach((node, at) => {
      if (!hidden.has(node.id)) (at < limit ? head : apart).push(item(node, at))
    })
    if (shown === list.length || searching) return [...head, ...apart]
    return [...head, moreRow(listKey, Math.min(limit, list.length), list.length, list[limit]?.id), ...apart]
  }

  /** "Show more (200/1,000)"; the first page it brings takes the focus. */
  function moreRow(listKey: string, shown: number, total: number, next: string | undefined) {
    return (
      <li key={`more-${listKey}`} className="doc-tree-more">
        <button
          type="button"
          className="link-button"
          onClick={() => {
            setCaps((current) => ({ ...current, [listKey]: (current[listKey] ?? TREE_STEP) + TREE_STEP }))
            if (next) setFocusAfter(next)
          }}
        >
          {t('docs.tree.more', { shown: shown.toLocaleString(locale), total: total.toLocaleString(locale) })}
        </button>
      </li>
    )
  }

  const add = () => (onDraft ? onDraft(null) : setCreating({ parentId: null }))
  const reload = () => void tree.refetch()
  // The group headings carry the Projects' names, which come with the Space: until they are here the list is not shown, since a
  // heading that first reads as an id and then as a name changes its height and moves every row under the pointer (a drag
  // that began on a row would begin on the next one).
  const loaded = tree.data !== undefined && !(groups && space.isPending)
  const failed = tree.isError
  const selectedNode = selectedId ? nodes.find((node) => node.id === selectedId) : undefined
  const treeBody = (
    <>
      {searching && shown.length === 0 ? (
        // This box reads titles only: say that, and hand the same words to the search that reads the text too.
        <p className="tree-empty" role="status">
          {t('docs.tree.noTitleMatch')}{' '}
          <Link to={`/w/${workspaceId}/search?${new URLSearchParams({ q: query.trim(), tab: 'doc' }).toString()}`}>{t('palette.search', { query: query.trim() })}</Link>
        </p>
      ) : rows.length === 0 ? <p className="tree-empty">{t('docs.tree.empty')}</p> : null}
      {projectId ? null : <TreeHelp empty={nodes.length === 0} />}
      <nav aria-label={t('docs.tree.label')}>
      <ul className="doc-tree" onKeyDown={onKeyDown}>
        {groups ? groups.map((group) => {
          const project = group.projectId ? space.data?.projects.find((item) => item.id === group.projectId) : undefined
          // Never the raw id: a Project in the trash is in no list, and one the person has no part in is not named to them.
          const trashedProject = nodes.find((node) => node.projectId === group.projectId && node.trashedProject)?.trashedProject
          const name = group.projectId ? (project?.name ?? trashedProject?.name ?? t(trashedProject ? 'docs.group.trashed' : 'docs.scope.project')) : t('docs.group.none')
          const openGroup = searching || !collapsedGroups.has(group.key)
          const listId = `doc-group-list-${group.key}`
          // A closed group still shows the page being looked at, so it is not lost from the list.
          const shownSelected = !openGroup && selectedId && forestHas(group.roots, selectedId) ? findInForest(group.roots, selectedId) : undefined
          return (
            <li key={`group-${group.key}`}>
              <button
                type="button"
                className={dropOn === `group:${group.key}` ? 'doc-group is-drop' : 'doc-group'}
                onDragOver={(event) => {
                  if (event.dataTransfer.types.includes('text/x-penfii-doc')) {
                    event.preventDefault()
                    setDropOn(`group:${group.key}`)
                  }
                }}
                onDragLeave={() => setDropOn((current) => (current === `group:${group.key}` ? null : current))}
                onDrop={(event) => {
                  event.preventDefault()
                  setDropOn(null)
                  setDragging(null)
                  const id = event.dataTransfer.getData('text/x-penfii-doc')
                  // Dropped on a Project's heading: the page goes to that Project's top level.
                  if (id) void moveTo(id, null, group.projectId)
                }}
                aria-expanded={openGroup}
                aria-controls={listId}
                onClick={() => setCollapsedGroups((current) => {
                  const next = new Set(current)
                  if (next.has(group.key)) next.delete(group.key)
                  else next.add(group.key)
                  return next
                })}
              >
                <span aria-hidden="true">{openGroup ? '▾' : '▸'}</span>
                {project?.ticketPrefix ? <span className="doc-group-key">{project.ticketPrefix}</span> : null}
                <span className="doc-group-name">{name}</span>
                <span className="doc-group-count">{num(group.count)}</span>
              </button>
              {openGroup || shownSelected ? (
                <ul id={listId}>{openGroup ? renderNodes(group.roots, 0, openIds, `group:${group.key}`) : renderNodes([shownSelected!], 0, new Set(), `group:${group.key}`)}</ul>
              ) : null}
            </li>
          )
        }) : renderNodes(roots, 0, openIds, 'root')}
        {searching && hidden.size > 0 ? moreRow(SEARCH_LIST, rows.length, allRows.length, allRows.find((row) => hidden.has(row.node.id))?.node.id) : null}
        {emptyDrop ? (
          <>
            {emptyDrop.shown.map((project) => (
              <li key={`drop-${project.id}`}>
                {/* Only a dragged Doc reaches these rows; the keyboard moves a Doc with the row's Move button. */}
                <div
                  aria-hidden="true"
                  data-drop-project={project.id}
                  className={dropOn === `empty:${project.id}` ? 'doc-group doc-drop-project is-drop' : 'doc-group doc-drop-project'}
                  onDragOver={(event) => {
                    if (event.dataTransfer.types.includes('text/x-penfii-doc')) {
                      event.preventDefault()
                      setDropOn(`empty:${project.id}`)
                    }
                  }}
                  onDragLeave={() => setDropOn((current) => (current === `empty:${project.id}` ? null : current))}
                  onDrop={(event) => {
                    event.preventDefault()
                    setDropOn(null)
                    setDragging(null)
                    const id = event.dataTransfer.getData('text/x-penfii-doc')
                    // Dropped on an empty Project: the page goes to that Project's top level.
                    if (id) void moveTo(id, null, project.id)
                  }}
                >
                  {project.ticketPrefix ? <span className="doc-group-key">{project.ticketPrefix}</span> : null}
                  <span className="doc-group-name">{t('docs.tree.moveInto', { name: project.name })}</span>
                </div>
              </li>
            ))}
            {emptyDrop.more ? (
              <li key="drop-more">
                <div
                  aria-hidden="true"
                  data-drop-project="more"
                  className={dropOn === 'empty:more' ? 'doc-group doc-drop-project is-drop' : 'doc-group doc-drop-project'}
                  onDragOver={(event) => {
                    if (event.dataTransfer.types.includes('text/x-penfii-doc')) {
                      event.preventDefault()
                      setDropOn('empty:more')
                    }
                  }}
                  onDragLeave={() => setDropOn((current) => (current === 'empty:more' ? null : current))}
                  onDrop={(event) => {
                    event.preventDefault()
                    setDropOn(null)
                    setDragging(null)
                    const id = event.dataTransfer.getData('text/x-penfii-doc')
                    const dropped = nodes.find((n) => n.id === id)
                    // More Projects than the list holds: the Move dialog picks one (and the place in it).
                    if (dropped) setMoving(dropped)
                  }}
                >
                  {t('docs.tree.moreProjects')}
                </div>
              </li>
            ) : null}
          </>
        ) : null}
      </ul>
      </nav>
    </>
  )
  const searchBox = <input ref={searchRef} className="doc-tree-search" value={query} aria-label={t('docs.tree.search')} placeholder={t('docs.tree.search')} onChange={(event) => setQuery(event.target.value)} />
  const notices = (
    <>
      {message ? <p className="board-error" role="alert">{message}</p> : null}
      {hiddenOpen ? (
        <p className="doc-tree-hidden" role="status">
          {t('docs.new.hiddenBySearch', { title: hiddenOpen.title || t('docs.untitled') })}{' '}
          <button type="button" className="link-button" onClick={() => setQuery('')}>{t('docs.new.showInList')}</button>
        </p>
      ) : null}
    </>
  )
  const homeRow = sidebar ? (
    <button type="button" className="tree-link doc-tree-home" aria-current={sidebar.homeCurrent ? 'page' : undefined} onClick={() => onSelect(null)}>
      <span className="nav-name">{t('shell.docs.home')}</span>
    </button>
  ) : null
  // A Project's sidebar has one Docs section holding everything; the global one has the shortcuts as a section of their own.
  const projectSection = Boolean(sidebar && projectId)
  const favorites = <FavoriteDocs workspaceId={workspaceId} projectId={projectId ?? null} nodes={nodes} selectedId={selectedId} onSelect={onSelect} foldSection={sidebar && !projectSection ? `${sidebar.fold}:favorites` : undefined} />
  const section = sidebar ? (
    <SidebarSection
      foldKey={navFoldKey(workspaceId, sidebar.fold)}
      title={sidebar.title}
      add={{ label: t('docs.new'), items: [{ id: 'new', label: t('docs.new'), run: add }] }}
      current={selectedNode ? <button type="button" className="tree-link doc-tree-open-current" aria-current="page" title={selectedNode.title || t('docs.untitled')} onClick={() => onSelect(selectedNode.id)}><span className="nav-name">{selectedNode.title || t('docs.untitled')}</span></button> : undefined}
      state={!loaded && !failed ? { kind: 'loading' } : !loaded ? { kind: 'error', message: t('docs.tree.loadError'), onRetry: reload } : undefined}
    >
      {projectSection ? <>{searchBox}{notices}{homeRow}{favorites}</> : null}
      {treeBody}
    </SidebarSection>
  ) : null
  return (
    <div className="doc-tree-wrap">
      {sidebar ? null : <button ref={newRef} type="button" className="nav-add" onClick={add}>+ {t('docs.new')}</button>}
      {projectSection ? null : searchBox}
      {projectSection ? null : notices}
      {projectSection ? null : homeRow}
      {projectSection ? null : favorites}
      {section ?? treeBody}
      <NewDocDialog open={creating !== null} workspaceId={workspaceId} suggestedProjectId={startScope(projectId ?? null, nodes.find((node) => node.id === creating?.parentId)).projectId} place={{ projectId: creating?.parentId ? null : (projectId ?? null), underParent: Boolean(creating?.parentId) }} onCreate={addPage} onClose={() => setCreating(null)} />
      <DeleteDocDialog
        workspaceId={workspaceId}
        node={confirm}
        onClose={() => {
          // Cancelled, or the page turned out to be gone: focus goes back to the row the question was asked about (the row's
          // buttons only show on hover, so the dialog's own return of focus would land on the page).
          const id = confirm?.id
          setConfirm(null)
          if (id) setTimeout(() => document.getElementById(`doc-row-${id}`)?.focus(), 0)
        }}
        onDeleted={deleted}
      />
      <MoveDocDialog
        workspaceId={workspaceId}
        node={moving}
        nodes={nodes}
        onClose={() => {
          // As after the delete question: back to the row whose button asked.
          const id = moving?.id
          setMoving(null)
          if (id) setTimeout(() => document.getElementById(`doc-row-${id}`)?.focus(), 0)
        }}
        onMove={(id, request) => {
          setMoving(null)
          void moveTo(id, request.parentId, request.projectId, { rescope: request.rescope === true, announce: true })
        }}
      />
    </div>
  )
}
