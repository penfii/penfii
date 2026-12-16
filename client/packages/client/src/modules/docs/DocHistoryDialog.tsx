import { useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import type { DocPage, DocVersionSummary } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../queryKeys'
import { queries } from '../../queries'
import { DocMarkdown } from './DocMarkdown'
import { formatDate } from '../../format'

/**
 * History: the Versions people created, newest first. A Version can be viewed, and restored: the server puts it back as a
 * new revision of the page (after this dialog's confirmation), keeping the page as it was as a Version. Hidden references
 * of the Version are the server's business; this dialog never sees or edits them.
 */
export function DocHistoryDialog({
  open,
  page,
  workspaceId,
  onClose,
  onRestore,
  restoreBlocked = false,
}: {
  open: boolean
  page: DocPage
  workspaceId: string
  onClose: () => void
  /** Restores the chosen Version on the server; resolves when done. Absent when the person cannot edit. */
  onRestore?: (versionNo: number) => Promise<void>
  /** An editing session is open: a restore would race the draft, so it waits. */
  restoreBlocked?: boolean
}) {
  const { t, locale } = useI18n()
  const [viewing, setViewing] = useState<number | null>(null)
  const [confirming, setConfirming] = useState<number | null>(null)
  const [restoring, setRestoring] = useState(false)
  const canRestore = onRestore !== undefined && !restoreBlocked
  const list = useInfiniteQuery({
    queryKey: queryKeys.docVersions(page.id),
    queryFn: ({ pageParam }) => api.getDocVersions(page.id, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    enabled: open,
  })
  const items: DocVersionSummary[] = list.data?.pages.flatMap((p) => p.items) ?? []
  const when = (iso: string) => formatDate(locale, { dateStyle: 'short', timeStyle: 'medium' }, new Date(iso))

  function close() {
    setViewing(null)
    setConfirming(null)
    onClose()
  }

  async function confirm(versionNo: number) {
    if (!onRestore || restoring) return
    setRestoring(true)
    try {
      await onRestore(versionNo)
      close()
    } finally {
      setRestoring(false)
    }
  }

  return (
    <Dialog open={open} title={t('docs.history.title')} onClose={close}>
      {confirming !== null ? (
        <div className="doc-history-confirm">
          <p>{t('docs.history.restoreConfirm', { no: String(confirming) })}</p>
          <div className="dialog-actions">
            <Button variant="ghost" disabled={restoring} onClick={() => setConfirming(null)}>{t('docs.cancel')}</Button>
            <Button disabled={restoring} onClick={() => void confirm(confirming)}>{restoring ? t('docs.history.restoring') : t('docs.history.restore')}</Button>
          </div>
        </div>
      ) : viewing !== null ? (
        <VersionPreview
          page={page}
          workspaceId={workspaceId}
          versionNo={viewing}
          onBack={() => setViewing(null)}
          onRestore={canRestore ? () => { setConfirming(viewing); setViewing(null) } : undefined}
        />
      ) : list.isPending ? (
        <p className="hint" role="status">{t('loading')}</p>
      ) : list.isError ? (
        <p className="board-error" role="alert">{t('docs.history.loadError')}</p>
      ) : items.length === 0 ? (
        <p className="hint">{t('docs.history.empty')}</p>
      ) : (
        <>
          {canRestore ? <p className="hint">{t('docs.history.restoreHint')}</p> : null}
          {onRestore && restoreBlocked ? <p className="hint" role="status">{t('docs.history.restoreEditing')}</p> : null}
          <ul className="doc-history">
            {items.map((item) => (
              <li key={item.versionNo} className="doc-history-row">
                <div>
                  <strong>{t('docs.history.item', { no: String(item.versionNo) })}</strong>
                  {' · '}
                  {item.title}
                  {item.isCurrent ? <span className="doc-badge">{t('docs.history.current')}</span> : null}
                  <div className="hint">{item.createdByName} · {when(item.createdAt)}</div>
                </div>
                <span className="doc-history-actions">
                  <Button variant="secondary" onClick={() => setViewing(item.versionNo)}>{t('docs.history.view')}</Button>
                  {canRestore ? <Button variant="secondary" onClick={() => setConfirming(item.versionNo)}>{t('docs.history.restore')}</Button> : null}
                </span>
              </li>
            ))}
          </ul>
          {list.hasNextPage ? (
            <Button variant="ghost" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{t('docs.history.more')}</Button>
          ) : null}
        </>
      )}
      <div className="dialog-actions">
        <Button variant="ghost" onClick={close}>{t('docs.close')}</Button>
      </div>
    </Dialog>
  )
}

function VersionPreview({
  page,
  workspaceId,
  versionNo,
  onBack,
  onRestore,
}: {
  page: DocPage
  workspaceId: string
  versionNo: number
  onBack: () => void
  onRestore?: () => void
}) {
  const { t } = useI18n()
  const version = useQuery({ ...queries.docVersion(page.id, versionNo), retry: false })
  return (
    <div className="doc-history-preview">
      <div className="doc-head">
        <Button variant="ghost" onClick={onBack}>{t('docs.history.back')}</Button>
        <span style={{ flex: 1 }} />
        {onRestore ? <Button onClick={onRestore}>{t('docs.history.restore')}</Button> : null}
      </div>
      {version.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {version.isError ? <p className="board-error" role="alert">{t('docs.history.loadError')}</p> : null}
      {version.data ? (
        <>
          <h3>{version.data.title}</h3>
          <DocMarkdown workspaceId={workspaceId} source={version.data.contentMd} context="document" headingIdPrefix={`version-${page.id}-${versionNo}-`} />
        </>
      ) : null}
    </div>
  )
}
