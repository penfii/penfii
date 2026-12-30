import { useEffect, useState, type MouseEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { RecentVisit, RecentVisitKind } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { isAccessRefusal } from '../../ui/accessRefusal'
import { api } from '../../api'
import { CloseIcon } from '../../design/icons'
import { notify } from '../../design/notices'
import { Badge, Button, EmptyState, Tabs } from '../../design/ui'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { IconChat, IconDocs, IconProjects, IconTicket } from '../../shell/icons'
import { QueryError } from '../../ui/QueryError'
import { GROUP_LABEL, RECENT_FILTERS, groupVisits, visitHref, visitKey } from './recentModel'
import { useClearVisits } from './useClearVisits'
import { useRecentSettings } from './useRecentSettings'
import { noAnswer } from '../../ui/lostAnswer'
import './recent.css'

const PAGE = 50

const KIND_ICON: Record<RecentVisitKind, () => React.JSX.Element> = { TICKET: IconTicket, DOC: IconDocs, CONVERSATION: IconChat, PROJECT: IconProjects }

/**
 * Recent visits (PFI-149): what the person opened lately in this Workspace, newest first, to come back to it. The list is
 * theirs alone. A row that can no longer be opened is not shown (the server leaves it out) and comes back if it can be opened
 * again; removing a row here is the person's own act.
 */
export function RecentPage() {
  const { t, locale } = useI18n()
  const { workspaceId = '' } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [filter, setFilter] = useState('all')
  const kind = RECENT_FILTERS.find((item) => item.id === filter)?.kind ?? null
  const first = useQuery({ ...queries.recentVisits(workspaceId, kind, PAGE), enabled: workspaceId.length > 0 })
  const { settings, change } = useRecentSettings(workspaceId)
  const { clear, dialog } = useClearVisits(workspaceId)
  // Pages after the first, read by cursor; any new read of the first page starts them again.
  const [more, setMore] = useState<{ items: RecentVisit[]; cursor: string | null; failed: boolean; loading: boolean } | null>(null)
  const held = first.data !== undefined
  useEffect(() => setMore(null), [first.dataUpdatedAt, filter, held])
  // What the person removed or found closed, hidden at once, before the server's list is read again.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const nextCursor = !first.data ? null : more ? more.cursor : first.data.nextCursor

  const visits = (first.data ? [...first.data.items, ...(more?.items ?? [])] : []).filter((visit, index, all) => !hidden.has(visitKey(visit)) && all.findIndex((other) => visitKey(other) === visitKey(visit)) === index)

  async function loadMore() {
    if (!nextCursor || more?.loading) return
    setMore({ items: more?.items ?? [], cursor: nextCursor, failed: false, loading: true })
    try {
      const page = await api.getRecentVisits(workspaceId, { kind: kind ?? undefined, cursor: nextCursor, limit: PAGE })
      setMore((current) => ({ items: [...(current?.items ?? []), ...page.items], cursor: page.nextCursor, failed: false, loading: false }))
    } catch (error) {
      // Refused: the first page is asked too, and its refusal takes what is shown away.
      if (isAccessRefusal(error)) void first.refetch()
      setMore((current) => ({ items: current?.items ?? [], cursor: nextCursor, failed: true, loading: false }))
    }
  }

  async function remove(visit: RecentVisit) {
    const key = visitKey(visit)
    setHidden((current) => new Set(current).add(key))
    try {
      await api.removeRecentVisit(workspaceId, visit.kind, visit.targetId)
      void queryClient.invalidateQueries({ queryKey: queryKeys.recentVisitSettings(workspaceId) })
    } catch (error) {
      // The row comes back where it was, with the reason.
      setHidden((current) => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
      notify({ kind: 'error', message: t(noAnswer(error) ? 'lost.done' : 'recent.removeFailed') })
    }
  }

  /**
   * The server checks again that the person may open it as the row is chosen. When it no longer can, the page stays, the
   * row is hidden and a notice says so; the record itself is kept and shows again if the target can be opened again.
   */
  async function open(event: MouseEvent<HTMLAnchorElement>, visit: RecentVisit, href: string) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    try {
      await api.recordRecentVisit(visit.kind, visit.targetId)
    } catch (error) {
      if (isApiError(error) && error.status === 404) {
        setHidden((current) => new Set(current).add(visitKey(visit)))
        notify({ kind: 'info', message: t('recent.unavailable') })
        return
      }
      // Anything else (a network failure) is for the screen that opens to say.
    }
    void navigate(href)
  }

  const groups = groupVisits(visits, new Date())
  const paused = settings.data?.enabled === false

  return (
    <div className="page-scroll recent-page">
      <header className="page-intro recent-head">
        <div>
          <h1>{t('recent.title')}</h1>
          <p className="hint">{t('recent.lead')}</p>
        </div>
        {visits.length > 0 || (settings.data?.count ?? 0) > 0 ? <Button type="button" variant="secondary" onClick={() => void clear()}>{t('recent.clear')}</Button> : null}
      </header>
      {paused ? (
        <div className="recent-paused" role="status">
          <span>{t('recent.paused')}</span>
          <Button type="button" variant="secondary" disabled={change.isPending} onClick={() => change.mutate({ enabled: true }, { onError: (error) => notify({ kind: 'error', message: t(noAnswer(error) ? 'lost.done' : 'recent.resumeFailed') }) })}>{t('recent.resume')}</Button>
        </div>
      ) : null}
      <Tabs tabs={RECENT_FILTERS.map((item) => ({ id: item.id, label: t(item.label) }))} value={filter} onChange={setFilter} />
      {first.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {first.isError ? <QueryError query={first} /> : null}
      {first.isSuccess && visits.length === 0 ? (
        <EmptyState title={t('recent.empty.title')} body={filter === 'all' ? t('recent.empty.body') : t('recent.empty.filtered')} />
      ) : null}
      {groups.map(({ group, items }) => (
        <section key={group} className="recent-group" aria-label={t(GROUP_LABEL[group])}>
          <h2>{t(GROUP_LABEL[group])}</h2>
          <ul className="recent-list">
            {items.map((visit) => {
              const href = visitHref(workspaceId, visit)
              const Icon = KIND_ICON[visit.kind]
              const place = visit.kind === 'DOC' ? (visit.projectName ?? t('recent.place.docs')) : visit.kind === 'CONVERSATION' ? (visit.conversationKind === 'DM' ? t('recent.place.dm') : (visit.projectName ?? t('recent.place.chat'))) : (visit.kind === 'PROJECT' ? t('recent.kind.PROJECT') : (visit.projectName ?? ''))
              const title = visit.title || (visit.conversationKind === 'DM' ? t('dm.short') : '')
              const body = (
                <>
                  <span className="recent-kind" title={t(`recent.kind.${visit.kind}`)}><Icon /></span>
                  <span className="recent-copy">
                    <span className="recent-title nav-name">{visit.conversationKind === 'CHANNEL' ? `# ${title}` : title}</span>
                    <span className="recent-place">{[place, formatMessageTime(visit.lastVisitedAt, locale)].filter(Boolean).join(' · ')}</span>
                  </span>
                  {visit.archived ? <Badge>{t('recent.archived')}</Badge> : null}
                </>
              )
              return (
                <li key={visitKey(visit)} className="recent-row">
                  {href ? <Link className="recent-link" to={href} onClick={(event) => void open(event, visit, href)}>{body}</Link> : <span className="recent-link">{body}</span>}
                  <button type="button" className="icon-button recent-remove" aria-label={t('recent.removeNamed', { title })} title={t('recent.remove')} onClick={() => void remove(visit)}>
                    <CloseIcon />
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
      {more?.failed ? <p className="hint" role="alert">{t('recent.moreError')}</p> : null}
      {nextCursor ? (
        <p className="recent-more">
          <Button type="button" variant="secondary" disabled={more?.loading} onClick={() => void loadMore()}>{more?.loading ? t('recent.loadingMore') : t('recent.more')}</Button>
        </p>
      ) : null}
      {dialog}
    </div>
  )
}
