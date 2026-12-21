import { useMemo, useState } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import type { TrashSort } from '@penfii/contracts'
import { api } from '../../api'
import { Button, useConfirm } from '../../design/ui'
import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../queryKeys'
import { queries } from '../../queries'
import { LoadMore, useSettledText } from '../work/LoadMore'
import { useAdminAction } from './useAdminAction'
import { refreshOwn } from '../work/ownWrites'

/**
 * A Project's trash, for the Project admin: when each Ticket is purged automatically (or why that is on
 * hold), whether it was archived, restore, and purge for good (`canPurge`: the server lets only the Project's admin do it). The server
 * searches, filters, sorts and counts the whole trash and hands it out a page at a time.
 */
/** The words for why a trashed Ticket cannot be purged yet (PFI-192). */
function blockedText(reason: 'project_archived' | 'children' | 'dependencies'): 'admin.trash.projectArchived' | 'admin.trash.hasChildren' | 'admin.trash.hasDependencies' {
  if (reason === 'project_archived') return 'admin.trash.projectArchived'
  return reason === 'children' ? 'admin.trash.hasChildren' : 'admin.trash.hasDependencies'
}

export function TrashSection({ projectId, canPurge }: { projectId: string; canPurge: boolean }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const { perform, busy, error, dialog } = useAdminAction()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<TrashSort>('recent')
  const [archivedOnly, setArchivedOnly] = useState(false)
  const q = useSettledText(query)
  const trash = useInfiniteQuery({ ...queries.projectTrash(projectId, { q, archived: archivedOnly ? true : null, sort }), placeholderData: (previous) => previous })
  const refresh = async () => {
    await refreshOwn(queryClient, [queryKeys.projectTrash(projectId), queryKeys.projectBoard(projectId), queryKeys.projectArchive(projectId)])
  }
  const first = trash.data?.pages[0]
  const shown = useMemo(() => trash.data?.pages.flatMap((page) => page.items) ?? [], [trash.data])
  const any = first !== undefined && first.total > 0
  const retentionDays = useMemo(() => {
    const sample = shown.find((ticket) => ticket.purgeAt)
    return sample?.purgeAt ? Math.round((Date.parse(sample.purgeAt) - Date.parse(sample.trashedAt)) / 86_400_000) : null
  }, [shown])

  return (
    <section className="permissions" aria-labelledby="trash-title">
      <h3 id="trash-title">{t('admin.trash.title')}</h3>
      <p className="hint">{retentionDays ? t('admin.trash.leadRetention', { days: String(retentionDays) }) : t('admin.trash.lead')}</p>
      {any && shown.length > 0 && !retentionDays ? <p className="hint">{t('admin.trash.purgeOff')}</p> : null}
      {trash.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {trash.isError && !trash.isFetchNextPageError ? (
        <p className="board-error" role="alert">
          {t('admin.loadError')} <Button variant="secondary" onClick={() => void trash.refetch()}>{t('admin.trash.retry')}</Button>
        </p>
      ) : null}
      {error ? <p className="board-error" role="alert">{error}</p> : null}
      {first && !any ? <p className="hint">{t('admin.trash.empty')}</p> : null}
      {first && any ? (
        <>
          <div className="list-tools">
            <input type="search" aria-label={t('admin.trash.search')} placeholder={t('admin.trash.searchPlaceholder')} value={query} onChange={(event) => setQuery(event.target.value)} />
            <label className="view-select">
              <span>{t('admin.trash.sort')}</span>
              <select value={sort} onChange={(event) => setSort(event.target.value as TrashSort)}>
                <option value="recent">{t('admin.trash.sort.recent')}</option>
                <option value="purge">{t('admin.trash.sort.purge')}</option>
                <option value="key">{t('admin.trash.sort.key')}</option>
              </select>
            </label>
            <label className="filter-choice">
              <input type="checkbox" checked={archivedOnly} onChange={(event) => setArchivedOnly(event.target.checked)} />
              <span>{t('admin.trash.filter.archived')}</span>
            </label>
            <small className="field-hint" role="status">{t('admin.trash.count', { shown: String(first.matched), total: String(first.total) })}</small>
          </div>
          {first.matched === 0 ? <p className="hint">{t('admin.trash.noMatch')}</p> : null}
          <ul className="plain-list">
            {shown.map((ticket) => (
              <li key={ticket.id} className="row-actions trash-row">
                <span>
                  <strong>{ticket.key}</strong> {ticket.title}
                  {ticket.archived ? <>{' '}<span className="where-chip">{t('admin.trash.archivedBadge')}</span></> : null}
                </span>
                <small className="hint">{t('admin.trash.by', { name: ticket.trashedByName ?? '', when: formatStamp(ticket.trashedAt, locale) })}</small>
                {ticket.purgeBlocked ? (
                  <small className="board-error trash-held">
                    {ticket.purgeAt ? `${t('admin.trash.held')}: ` : ''}{t(blockedText(ticket.purgeBlocked))}
                  </small>
                ) : ticket.purgeAt ? (
                  <small className="hint">{t('admin.trash.purgeAt', { when: formatStamp(ticket.purgeAt, locale) })}</small>
                ) : (
                  <small className="hint">{t('admin.trash.noAuto')}</small>
                )}
                {ticket.archived ? <small className="hint">{t('admin.trash.archivedNote')}</small> : null}
                <Button variant="secondary" disabled={busy} aria-label={`${t('admin.trash.restore')} ${ticket.key}`} onClick={() => void perform(() => api.restoreTicketFromTrash(ticket.id), refresh)}>
                  {t('admin.trash.restore')}
                </Button>
                {canPurge ? (
                  <Button
                    variant="ghost"
                    disabled={busy || Boolean(ticket.purgeBlocked)}
                    title={ticket.purgeBlocked ? t(blockedText(ticket.purgeBlocked)) : undefined}
                    aria-label={`${t('admin.trash.purge')} ${ticket.key}`}
                    onClick={() => {
                      void confirm({ title: t('admin.trash.purge'), body: t('admin.trash.purgeConfirm', { key: ticket.key }), confirmLabel: t('admin.trash.purge') }).then((ok) => {
                        if (ok) void perform(() => api.purgeTicket(ticket.id), refresh)
                      })
                    }}
                  >
                    {t('admin.trash.purge')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          <LoadMore
            list={trash}
            labels={{ more: t('admin.trash.more', { loaded: String(shown.length), matched: String(first.matched) }), loading: t('admin.trash.loadingMore'), error: t('admin.trash.moreError'), retry: t('admin.trash.retry') }}
          />
        </>
      ) : null}
      {dialog}
      {confirmDialog}
    </section>
  )
}
