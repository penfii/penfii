import { Link } from 'react-router'
import { useI18n } from '../../i18n/I18nProvider'
import { Popover } from '../work/Popover'
import { ancestorIds } from './treeModel'
import { useDocTree } from './useDocs'

/**
 * Where the open page is (PR-24): Docs, the top page, the pages between (folded behind "…" so a deep page does not cut
 * every name to nothing), the parent, then the page itself. Each one is a link that opens it. The ancestors come from the
 * tree the sidebar already reads; a page the person cannot see is simply not named.
 */
export function DocCrumb({ workspaceId, docId, parentId, scopeProjectId, title }: {
  workspaceId: string
  docId: string
  parentId: string | null
  scopeProjectId?: string | null
  title: string
}) {
  const { t } = useI18n()
  const tree = useDocTree(workspaceId, scopeProjectId)
  const nodes = tree.data ?? []
  const byId = new Map(nodes.map((node) => [node.id, node]))
  // The page's own parent first: the tree may not hold the page yet (just created), but it holds the parent.
  const path = parentId && byId.has(parentId) ? [parentId, ...ancestorIds(nodes, parentId)].reverse() : []
  const name = (id: string) => byId.get(id)?.title || t('docs.untitled')
  const link = (id: string, onClick?: () => void) => (
    <Link to={{ search: `?doc=${encodeURIComponent(id)}` }} title={name(id)} onClick={onClick}>{name(id)}</Link>
  )
  const between = path.slice(1, -1)
  const shown = path.length > 2 ? [path[0]!, path[path.length - 1]!] : path
  return (
    <nav className="doc-crumb" aria-label={t('nav.docs')}>
      <Link to={{ search: '' }} className="doc-crumb-home">{t('nav.docs')}</Link>
      {shown.map((id, index) => (
        <span key={id} className="doc-crumb-step">
          <span aria-hidden="true">›</span>
          {index === 1 && between.length > 0 ? (
            <>
              <Popover float label={t('docs.crumb.more')} icon={<span aria-hidden="true">…</span>} iconOnly className="doc-crumb-more">
                {(close) => <div className="menu-list doc-crumb-list">{between.map((id) => <span key={id}>{link(id, close)}</span>)}</div>}
              </Popover>
              <span aria-hidden="true">›</span>
            </>
          ) : null}
          {link(id)}
        </span>
      ))}
      <span aria-hidden="true">›</span>
      <b aria-current="page" data-doc={docId}>{title}</b>
    </nav>
  )
}
