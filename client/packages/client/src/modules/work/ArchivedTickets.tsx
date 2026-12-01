import { useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { ArchiveSort } from '@penfii/contracts'
import { Button } from '../../design/ui'
import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { LoadMore, useSettledText } from './LoadMore'

const KINDS = ['EPIC', 'TASK', 'SUBTASK'] as const

/**
 * The Project's archived Tickets: readable by anyone who can read the Project, opened read-only in the
 * panel. The server searches, filters, sorts and counts the whole archive the person may see and hands
 * it out a page at a time; the list scrolls on its own and loads the next page on the way down.
 */
export function ArchivedTickets({ projectId, onOpen, onClose }: { projectId: string; onOpen: (ticketId: string) => void; onClose: () => void }) {
  const { t, locale } = useI18n()
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [sort, setSort] = useState<ArchiveSort>('recent')
  const q = useSettledText(query)
  const archive = useInfiniteQuery({ ...queries.projectArchive(projectId, { q, kind, sort }), placeholderData: (previous) => previous })
  const first = archive.data?.pages[0]
  const rows = archive.data?.pages.flatMap((page) => page.items) ?? []
  const empty = first !== undefined && first.total === 0
  return (
    <section className="archive-panel" aria-labelledby="archive-title">
      <header className="archive-head">
        <h3 id="archive-title">{t('archive.title')}</h3>
        <Button type="button" variant="ghost" onClick={onClose}>{t('archive.close')}</Button>
      </header>
      <p className="hint">{t('archive.lead')}</p>
      {archive.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {archive.isError && !archive.isFetchNextPageError ? (
        <p className="board-error" role="alert">
          {t('archive.error.generic')} <Button type="button" variant="secondary" onClick={() => void archive.refetch()}>{t('archive.retry')}</Button>
        </p>
      ) : null}
      {empty ? <p className="hint">{t('archive.empty')}</p> : null}
      {first && !empty ? (
        <>
          <div className="list-tools">
            <input type="search" aria-label={t('archive.search')} placeholder={t('archive.searchPlaceholder')} value={query} onChange={(event) => setQuery(event.target.value)} />
            <label className="view-select">
              <span>{t('archive.kind')}</span>
              <select value={kind} onChange={(event) => setKind(event.target.value)}>
                <option value="">{t('archive.kind.all')}</option>
                {KINDS.map((item) => <option key={item} value={item}>{t(`work.kind.${item}`)}</option>)}
              </select>
            </label>
            <label className="view-select">
              <span>{t('archive.sort')}</span>
              <select value={sort} onChange={(event) => setSort(event.target.value as ArchiveSort)}>
                <option value="recent">{t('archive.sort.recent')}</option>
                <option value="oldest">{t('archive.sort.oldest')}</option>
                <option value="key">{t('archive.sort.key')}</option>
              </select>
            </label>
            <small className="field-hint" role="status">{t('archive.count', { shown: String(first.matched), total: String(first.total) })}</small>
          </div>
          {/* The list scrolls by itself so its last row is reachable however tall the page around it is. */}
          <div className="lifecycle-scroll" tabIndex={0} role="region" aria-label={t('archive.listLabel')} aria-busy={archive.isFetching}>
            {first.matched === 0 ? <p className="hint">{t('archive.noMatch')}</p> : null}
            <ul className="plain-list">
              {rows.map((ticket) => (
                <li key={ticket.id} className="row-actions">
                  <button type="button" className="link-button" onClick={() => onOpen(ticket.id)}>
                    <strong>{ticket.key}</strong> {ticket.title}
                  </button>
                  <small className="hint">{t('archive.by', { name: ticket.archivedByName ?? '', when: formatStamp(ticket.archivedAt, locale) })}</small>
                  {ticket.trashed ? <small className="hint">{t('archive.trashedNote')}</small> : null}
                </li>
              ))}
            </ul>
            <LoadMore
              list={archive}
              labels={{ more: t('archive.more', { loaded: String(rows.length), matched: String(first.matched) }), loading: t('archive.loadingMore'), error: t('archive.moreError'), retry: t('archive.retry') }}
            />
          </div>
        </>
      ) : null}
    </section>
  )
}
