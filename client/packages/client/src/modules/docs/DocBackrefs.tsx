import { useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../queryKeys'
import { referencePath } from '../../markdown/referenceTarget'

const SHOWN = 3

type Kind = 'DOC' | 'TICKET'

/**
 * What really points at this Doc, in the info panel: Docs (open) and Tickets (folded), three of each with "View all".
 * The counts are the sources the viewer may read. A group with none is not drawn, and the whole section disappears when
 * both are empty; a group still loading or failed says so and is never mistaken for an empty one.
 */
export function DocBackrefs({ docId, workspaceId }: { docId: string; workspaceId: string }) {
  const { t } = useI18n()
  const docs = useGroup(docId, 'DOC')
  const tickets = useGroup(docId, 'TICKET')
  const settledEmpty = (g: ReturnType<typeof useGroup>) => g.isSuccess && (g.data?.pages[0]?.count ?? 0) === 0
  if (settledEmpty(docs) && settledEmpty(tickets)) return null
  return (
    <section className="referenced-by doc-backrefs" aria-label={t('docs.incoming.title')}>
      <h2>{t('docs.incoming.title')}</h2>
      <Group kind="DOC" query={docs} workspaceId={workspaceId} open />
      <Group kind="TICKET" query={tickets} workspaceId={workspaceId} />
    </section>
  )
}

function useGroup(docId: string, kind: Kind) {
  return useInfiniteQuery({
    queryKey: queryKeys.docBackrefs(docId, kind),
    queryFn: ({ pageParam }) => api.getDocReferences(docId, kind, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  })
}

function Group({ kind, query, workspaceId, open = false }: { kind: Kind; query: ReturnType<typeof useGroup>; workspaceId: string; open?: boolean }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(open)
  const [all, setAll] = useState(false)
  const label = t(kind === 'DOC' ? 'docs.backrefs.docs' : 'docs.backrefs.tickets')
  if (query.isPending) return <p className="hint" role="status" data-group={kind}>{label} · {t('loading')}</p>
  if (query.isError) {
    return (
      <p className="board-error" role="alert" data-group={kind}>
        {label} · {t('docs.refs.error')} <Button variant="ghost" onClick={() => void query.refetch()}>{t('docs.refs.retry')}</Button>
      </p>
    )
  }
  const count = query.data.pages[0]?.count ?? 0
  if (count === 0) return null
  const items = query.data.pages.flatMap((page) => page.items)
  const shown = all ? items : items.slice(0, SHOWN)
  const listId = `backrefs-${kind.toLowerCase()}`
  return (
    <div className="backref-group" data-group={kind}>
      <button type="button" className="backref-head" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded((value) => !value)}>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span> {label} <small className="hint">{count}</small>
      </button>
      {expanded ? (
        <>
          <ul className="result-list" id={listId}>
            {shown.map((item) => {
              const href = item.sourceKind === 'DOC'
                ? referencePath(workspaceId, 'DOC', item.sourceId, undefined)
                : referencePath(workspaceId, 'TICKET', item.sourceId, item.context.projectId ?? undefined)
              const title = item.title || t('docs.untitled')
              return (
                <li key={`${item.sourceKind}:${item.sourceId}`} className="result-hit">
                  {href ? <Link to={href}>{item.key ? <small className="where-chip">{item.key}</small> : null} <strong>{title}</strong></Link> : <span>{item.key} {title}</span>}
                </li>
              )
            })}
          </ul>
          {!all && count > SHOWN ? <Button variant="ghost" onClick={() => setAll(true)}>{t('docs.backrefs.all')}</Button> : null}
          {all && query.hasNextPage ? <Button variant="secondary" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t('docs.refs.more')}</Button> : null}
          {all && !query.hasNextPage && count > SHOWN ? <Button variant="ghost" onClick={() => setAll(false)}>{t('docs.backrefs.fewer')}</Button> : null}
        </>
      ) : null}
    </div>
  )
}
