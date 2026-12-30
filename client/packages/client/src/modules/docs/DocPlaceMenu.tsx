import { useSearchParams } from 'react-router'
import type { DocNode, DocPage } from '@penfii/contracts'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import { CopyFallback, writeClipboard } from '../../ui/clipboard'
import { DeleteDocDialog } from './DeleteDocDialog'
import { MoveDocDialog } from './MoveDocDialog'
import { ruleCode, useDocTree } from './useDocs'
import { useMoveDoc } from './useMoveDoc'
import { noAnswer } from '../../ui/lostAnswer'

/** A dialog asked for from the page's menu; the menu closes when an entry is chosen, so the dialogs live beside it. */
export type PlaceAction = { kind: 'move' } | { kind: 'delete' } | { kind: 'copyFailed'; link: string } | null

/**
 * What the tree offers for a page, offered by the page's own More menu (PR-25): a new sub-page, Move and Copy link
 * (`DocPlaceEntries`), and Delete last (`DocDeleteEntry`), each only to a person who may do it.
 */
export function DocPlaceEntries({ workspaceId, page, close, onAction }: { workspaceId: string; page: DocPage; close: () => void; onAction: (action: PlaceAction) => void }) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  return (
    <>
      {page.rights.edit ? (
        <button
          type="button"
          onClick={() => {
            close()
            const next = new URLSearchParams(params)
            next.delete('doc')
            next.delete('edit')
            next.set('draft', '1')
            next.set('parent', page.id)
            setParams(next)
          }}
        >
          {t('docs.tree.addChild')}
        </button>
      ) : null}
      {page.rights.edit ? <button type="button" onClick={() => { close(); onAction({ kind: 'move' }) }}>{t('docs.tree.move')}</button> : null}
      <button
        type="button"
        onClick={() => {
          close()
          const link = `${window.location.origin}/w/${workspaceId}/docs?doc=${page.id}`
          void writeClipboard(link).then((copied) => (copied ? notify({ message: t('docs.linkCopied') }) : onAction({ kind: 'copyFailed', link })))
        }}
      >
        {t('docs.copyLink')}
      </button>
    </>
  )
}

export function DocDeleteEntry({ page, close, onAction }: { page: DocPage; close: () => void; onAction: (action: PlaceAction) => void }) {
  const { t } = useI18n()
  return page.rights.manage ? <button type="button" className="menu-danger" onClick={() => { close(); onAction({ kind: 'delete' }) }}>{t('docs.del.confirm')}</button> : null
}

export function DocPlaceDialogs({ workspaceId, page, scopeProjectId, action, onDone }: {
  workspaceId: string
  page: DocPage
  scopeProjectId?: string | null
  action: PlaceAction
  onDone: () => void
}) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const tree = useDocTree(workspaceId, scopeProjectId)
  const move = useMoveDoc(workspaceId)
  const nodes = tree.data ?? []
  // The tree's row when it is there; otherwise the page itself.
  const node: DocNode = nodes.find((item) => item.id === page.id) ?? {
    id: page.id, parentId: page.parentId, title: page.title, position: page.position, visibility: page.visibility,
    projectId: page.projectId, updatedAt: page.updatedAt, rights: page.rights,
  }
  const withPage = nodes.some((item) => item.id === page.id) ? nodes : [...nodes, node]
  return (
    <>
      <MoveDocDialog
        workspaceId={workspaceId}
        node={action?.kind === 'move' ? node : null}
        nodes={withPage}
        onClose={onDone}
        onMove={(id, request) => {
          onDone()
          void move(withPage, id, request.parentId, request.projectId, { rescope: request.rescope === true, announce: true }).catch((error: unknown) => {
            const code = ruleCode(error)
            notify({ kind: 'error', message: code === 'doc_cycle' ? t('docs.tree.cycle') : code === 'doc_parent_invalid' ? t('docs.tree.parentInvalid') : t(noAnswer(error) ? 'lost.done' : 'docs.move.failed') })
          })
        }}
      />
      <DeleteDocDialog
        workspaceId={workspaceId}
        node={action?.kind === 'delete' ? node : null}
        onClose={onDone}
        onDeleted={() => {
          onDone()
          const next = new URLSearchParams(params)
          next.delete('doc')
          next.delete('edit')
          setParams(next)
        }}
      />
      {action?.kind === 'copyFailed' ? <CopyFallback value={action.link} onClose={onDone} /> : null}
    </>
  )
}
