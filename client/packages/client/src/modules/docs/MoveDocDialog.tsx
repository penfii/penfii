import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { DocMovePreview, DocNode } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog, Select } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { buildTree, canMoveUnder, expandAll, flatten } from './treeModel'
import { projectLabel } from '../../format'

/** `rescope`: a page shared with its project is shared with the target project after the move (PR-23). */
export type MoveRequest = { parentId: string | null; projectId: string | null; rescope?: boolean }

/**
 * Moves a page, and with it its sub-pages, to a place and a Project in one step. The summary below the choice is
 * the server's own preview of the same move, so what is shown is what will happen; the dialog never guesses a rule.
 */
export function MoveDocDialog(props: {
  workspaceId: string
  node: DocNode | null
  nodes: DocNode[]
  onClose: () => void
  onMove: (id: string, request: MoveRequest) => void
}) {
  const { node, ...rest } = props
  return node ? <MoveDocForm node={node} {...rest} /> : null
}

function MoveDocForm({ workspaceId, node, nodes, onClose, onMove }: {
  workspaceId: string
  node: DocNode
  nodes: DocNode[]
  onClose: () => void
  onMove: (id: string, request: MoveRequest) => void
}) {
  const { t } = useI18n()
  const space = useQuery(queries.space(workspaceId))
  const [project, setProject] = useState<string>(node.projectId ?? '')
  const [parent, setParent] = useState<string>(node.parentId ?? '')
  const [preview, setPreview] = useState<DocMovePreview | 'loading' | 'failed'>('loading')
  const [rescope, setRescope] = useState(true)

  const id = node.id
  useEffect(() => {
    let live = true
    setPreview('loading')
    api.previewMoveDoc(id, { parentId: parent || null, projectId: project || null })
      .then((result) => { if (live) setPreview(result) })
      .catch(() => { if (live) setPreview('failed') })
    return () => { live = false }
  }, [id, parent, project])

  const projects = space.data?.projects ?? []
  const nameOf = (projectId: string | null) => (projectId ? (projects.find((p) => p.id === projectId)?.name ?? projectId) : t('docs.move.noProject'))
  // The parent is one of the target Project's pages; a page cannot go under itself or its own subpages.
  const sharedWithProject = node.visibility === 'PROJECT' && project !== (node.projectId ?? '')
  // Only someone who manages the page may change its sharing, and only toward a project.
  const canRescope = node.rights.manage && project !== ''
  const parents = nodes.filter((n) => n.id !== node.id && (n.projectId ?? '') === project && canMoveUnder(nodes, node.id, n.id) && n.rights.edit)
  // In tree order and indented by level, so two pages of the same name are told apart by where they sit (PR-24).
  const allowed = new Set(parents.map((n) => n.id))
  const inProject = buildTree(nodes.filter((n) => (n.projectId ?? '') === project))
  const places = flatten(inProject, expandAll(inProject)).filter((row) => allowed.has(row.node.id))
  return (
    <Dialog open title={t('docs.move.title')} onClose={onClose} presentation="full">
      <label className="field">
        <span>{t('docs.move.project')}</span>
        <Select value={project} onChange={(event) => { setProject(event.target.value); setParent('') }} disabled={!node.rights.manage}>
          <option value="">{t('docs.move.noProject')}</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{projectLabel(p, projects)}</option>)}
        </Select>
      </label>
      <label className="field">
        <span>{t('docs.move.parent')}</span>
        <Select value={parent} onChange={(event) => setParent(event.target.value)}>
          <option value="">{t('docs.move.top')}</option>
          {places.map(({ node: n, depth }) => <option key={n.id} value={n.id}>{'\u00a0'.repeat(Math.min(depth, 6) * 3)}{n.title || t('docs.untitled')}</option>)}
        </Select>
      </label>
      <p className="hint" role="status" aria-live="polite">
        {preview === 'loading' ? t('docs.move.checking') : null}
        {preview === 'failed' ? t('docs.move.failed') : null}
        {preview !== 'loading' && preview !== 'failed' && !preview.ok ? t('docs.move.blocked', { message: preview.message }) : null}
        {preview !== 'loading' && preview !== 'failed' && preview.ok ? (
          <>
            {preview.plan.pages > 1 ? t('docs.move.pages', { count: String(preview.plan.pages - 1) }) : t('docs.move.pagesOne')}
            {preview.plan.changesProject ? <> {t('docs.move.changesProject', { from: nameOf(preview.plan.fromProjectId), to: nameOf(preview.plan.toProjectId) })}</> : null}
          </>
        ) : null}
      </p>
      {/* Sharing does not follow the page by itself: a page shared with its project would stay visible only to the old
          project's people. Say so, and offer to share it with the new project instead (PR-23). */}
      {sharedWithProject ? (
        <div className="doc-move-scope">
          {canRescope ? (
            <label className="doc-move-check">
              <input type="checkbox" checked={rescope} onChange={(event) => setRescope(event.target.checked)} />
              {t('docs.move.rescope', { to: nameOf(project) })}
            </label>
          ) : null}
          {!canRescope || !rescope ? <p className="hint">{project ? t('docs.move.staysScoped', { to: nameOf(project), from: nameOf(node.projectId) }) : t('docs.move.staysScopedNoProject', { from: nameOf(node.projectId) })}</p> : null}
        </div>
      ) : null}
      <div className="dialog-actions">
        <Button variant="ghost" onClick={onClose}>{t('docs.dismiss')}</Button>
        <Button
          disabled={preview === 'loading' || preview === 'failed' || !preview.ok}
          onClick={() => onMove(node.id, { parentId: parent || null, projectId: project || null, ...(sharedWithProject && canRescope && rescope ? { rescope: true } : {}) })}
        >
          {t('docs.move.confirm')}
        </Button>
      </div>
    </Dialog>
  )
}
