import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router'
import { useInfiniteQuery, useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query'
import { readFilled } from './feedPages'
import type { DocActivityItem, DocActivityKind, DocProjectConflict, DocRecentItem } from '@penfii/contracts'
import { api } from '../../api'
import { isNotFound } from '@penfii/api-client'
import { Button, EmptyState, useConfirm } from '../../design/ui'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { setKey, valueOf } from '../search/searchQuery'
import { queryKeys } from '../../queryKeys'
import { QueryError } from '../../ui/QueryError'
import { findNewDocDraft, type FoundNewDocDraft } from './newDocDraft'
import { KeyDocsManager } from './KeyDocsManager'
import { useSession } from '../identity/useSession'
import { useCreateIfAvailable } from '../../shell/create'
import { isWorkspaceManager } from '../spaces/capabilities'
import { useWorkspaceRole } from '../spaces/useWorkspaceRole'

/** A card of the doc home. Each one loads and fails on its own: one card failing never blanks the others. */
function Card({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="doc-home-card" aria-label={title}>
      <header><h2>{title}</h2>{action}</header>
      {children}
    </section>
  )
}

const docLink = (id: string) => ({ search: `?doc=${id}` })

function RecentCard({ workspaceId, projectId }: { workspaceId: string; projectId: string | null }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const recent = useQuery(queries.docRecent(workspaceId, projectId))
  // The same record and the same recording switch as the Recent visits page (PFI-149).
  const recording = useQuery({ ...queries.recentVisitSettings(workspaceId), enabled: workspaceId.length > 0 })
  const [note, setNote] = useState<string | null>(null)
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.all.docRecent(workspaceId) })
  async function clear() {
    try {
      await api.clearDocViews(workspaceId)
      setNote(t('docs.home.recent.cleared'))
    } catch {
      setNote(t('docs.home.recent.clearFailed'))
    }
    await refresh()
  }
  async function forget(item: DocRecentItem) {
    try {
      await api.deleteDocView(item.docId)
    } catch {
      setNote(t('docs.home.recent.clearFailed'))
    }
    await refresh()
  }
  return (
    <Card title={t('docs.home.recent.title')} action={<button type="button" className="link-button" onClick={() => void clear()}>{t('docs.home.recent.clear')}</button>}>
      {recent.isError ? <QueryError query={recent} compact /> : null}
      {note ? <p className="hint" role="status">{note}</p> : null}
      {recording.data?.enabled === false ? <p className="hint" role="status">{t('recent.docHomePaused')} <Link to={`/w/${workspaceId}/settings/recent`}>{t('recent.docHomeSettings')}</Link></p> : null}
      {recent.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {recent.data && recent.data.items.length === 0 ? <p className="hint">{recent.data.nextCursor ? t('docs.home.feed.olderOnly') : t('docs.home.recent.empty')}</p> : null}
      <ul className="doc-home-list">
        {recent.data?.items.map((item) => (
          <li key={item.docId}>
            <Link to={docLink(item.docId)}>{item.title || t('docs.untitled')}</Link>
            <small className="hint">
              {item.projectName ? `${item.projectName} · ` : ''}
              {item.kinds.map((k) => t(`docs.home.kind.${k.kind}` as 'docs.home.kind.VIEWED')).join(' · ')}
              {' · '}
              <time dateTime={item.lastAt}>{formatMessageTime(item.lastAt, locale)}</time>
            </small>
            {item.kinds.some((k) => k.kind === 'VIEWED') ? (
              <button type="button" className="link-button" aria-label={t('docs.home.recent.forget')} onClick={() => void forget(item)}>×</button>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  )
}

function FavoritesCard({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const favorites = useQuery(queries.favorites(workspaceId))
  const docs = favorites.data?.filter((item) => item.kind === 'DOC' && item.available) ?? []
  return (
    <Card title={t('docs.home.fav.title')}>
      {favorites.isError ? <QueryError query={favorites} compact /> : null}
      {favorites.data && docs.length === 0 ? <p className="hint">{t('docs.home.fav.empty')}</p> : null}
      <ul className="doc-home-list">
        {docs.map((item) => <li key={item.targetId}><Link to={docLink(item.targetId)}>{item.title || t('docs.untitled')}</Link></li>)}
      </ul>
    </Card>
  )
}

function KeyDocsCard({ workspaceId, projectId }: { workspaceId: string; projectId: string | null }) {
  const { t } = useI18n()
  const home = useQuery(queries.docHome(workspaceId, projectId))
  // On a project's home only someone who may change its pins sees the entry; the all-Docs home asks for the project.
  const pins = useQuery({ ...queries.projectPins(projectId ?? ''), enabled: projectId !== null })
  const [managing, setManaging] = useState(false)
  const withKeys = home.data?.projects.filter((p) => p.keyDocs.length > 0) ?? []
  const mayManage = projectId === null || pins.data?.canManage === true
  return (
    <Card
      title={t('docs.home.key.title')}
      action={mayManage ? <button type="button" className="link-button" onClick={() => setManaging(true)}>{t('docs.home.key.manage')}</button> : undefined}
    >
      <KeyDocsManager
        workspaceId={workspaceId}
        projectId={projectId}
        open={managing}
        onClose={() => {
          setManaging(false)
          void home.refetch()
        }}
      />
      {home.isError ? <QueryError query={home} compact /> : null}
      {home.data && withKeys.length === 0 ? <p className="hint">{t('docs.home.key.empty')}</p> : null}
      {withKeys.map((project) => (
        <div key={project.projectId}>
          {projectId ? null : <h3>{project.name}</h3>}
          <ul className="doc-home-list">
            {project.keyDocs.map((key) => <li key={key.pinId}><Link to={docLink(key.docId)}>{key.title || t('docs.untitled')}</Link></li>)}
          </ul>
        </div>
      ))}
    </Card>
  )
}

export function activityLine(item: DocActivityItem, t: ReturnType<typeof useI18n>['t']): string {
  const who = item.actorName ?? t('docs.home.feed.someone')
  if (item.kind === 'EDITED' && item.count > 1) return t('docs.home.feed.EDITED.many', { who, count: String(item.count) })
  return t(`docs.home.feed.${item.kind}` as 'docs.home.feed.CREATED', { who })
}

function FeedRow({ item }: { item: DocActivityItem }) {
  const { t, locale } = useI18n()
  const search = item.kind === 'COMMENTED' && item.detail?.commentId ? `?doc=${item.docId}&comment=${item.detail.commentId}` : `?doc=${item.docId}`
  return (
    <li>
      <span>{activityLine(item, t)}</span>
      <Link to={{ search }}>{item.title || t('docs.untitled')}</Link>
      <small className="hint">
        {item.projectName ? `${item.projectName} · ` : ''}
        <time dateTime={item.at}>{formatMessageTime(item.at, locale)}</time>
      </small>
    </li>
  )
}

function FeedCard({ workspaceId, projectId, onMore }: { workspaceId: string; projectId: string | null; onMore: () => void }) {
  const { t } = useI18n()
  const feed = useQuery(queries.docActivity(workspaceId, projectId))
  return (
    <Card title={t('docs.home.feed.title')} action={<button type="button" className="link-button" onClick={onMore}>{t('docs.home.feed.more')}</button>}>
      {feed.isError ? <QueryError query={feed} compact /> : null}
      {feed.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {feed.data && feed.data.items.length === 0 ? <p className="hint">{feed.data.nextCursor ? t('docs.home.feed.olderOnly') : t('docs.home.feed.empty')}</p> : null}
      <ul className="doc-home-list">{feed.data?.items.map((item, index) => <FeedRow key={`${item.docId}:${item.kind}:${item.at}:${index}`} item={item} />)}</ul>
    </Card>
  )
}

function ProjectsCard({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n()
  const home = useQuery(queries.docHome(workspaceId, null))
  return (
    <Card title={t('docs.home.projects.title')}>
      {home.isError ? <QueryError query={home} compact /> : null}
      {home.data && home.data.projects.length === 0 && !home.data.unassigned ? <p className="hint">{t('docs.home.projects.empty')}</p> : null}
      <ul className="doc-home-list">
        {home.data?.projects.map((project) => (
          <li key={project.projectId}>
            <Link to={`/w/${workspaceId}/projects/${project.projectId}/docs`}>{project.name}</Link>
            <small className="hint">
              {t('docs.home.projects.docs', { count: String(project.docCount) })}
              {project.latest ? (
                <>
                  {' · '}<Link to={docLink(project.latest.docId)}>{project.latest.title || t('docs.untitled')}</Link>
                  {' · '}<time dateTime={project.latest.at} title={t('docs.home.projects.updatedAt')}>{t('docs.home.projects.updated', { when: formatMessageTime(project.latest.at, locale) })}</time>
                </>
              ) : null}
            </small>
          </li>
        ))}
        {home.data?.unassigned ? (
          <li>
            <strong>{t('docs.home.projects.none')}</strong>
            <small className="hint">
              {t('docs.home.projects.docs', { count: String(home.data.unassigned.docCount) })}
              {home.data.unassigned.latest ? (
                <>
                  {' · '}<Link to={docLink(home.data.unassigned.latest.docId)}>{home.data.unassigned.latest.title || t('docs.untitled')}</Link>
                  {' · '}<time dateTime={home.data.unassigned.latest.at}>{t('docs.home.projects.updated', { when: formatMessageTime(home.data.unassigned.latest.at, locale) })}</time>
                </>
              ) : null}
            </small>
          </li>
        ) : null}
      </ul>
    </Card>
  )
}

function DraftCard({ workspaceId, tick, checking, onContinue, onDiscard }: { workspaceId: string; tick: number; checking: boolean; onContinue: (found: FoundNewDocDraft) => void; onDiscard: (found: FoundNewDocDraft) => void }) {
  const { t } = useI18n()
  const userId = useSession().data?.id
  const [found, setFound] = useState<FoundNewDocDraft | null>(null)
  useEffect(() => {
    if (!userId) return
    let live = true
    void findNewDocDraft(userId, workspaceId).then((next) => { if (live) setFound(next) })
    return () => { live = false }
  }, [userId, workspaceId, tick])
  if (!found) return null
  return (
    <Card title={t('docs.home.draft.title')}>
      <p className="hint">{found.draft.title ? `“${found.draft.title}” · ` : ''}{t('docs.home.draft.body')}</p>
      {found.draft.oldFormat ? <p className="hint">{t('docs.draft.oldFormat')}</p> : null}
      {found.others > 0 ? <p className="hint">{t('docs.draft.others', { count: String(found.others) })}</p> : null}
      <div className="doc-home-actions">
        <Button disabled={checking} onClick={() => onContinue(found)}>{t('docs.home.draft.continue')}</Button>
        <Button disabled={checking} variant="secondary" onClick={() => onDiscard(found)}>{t('docs.home.draft.discard')}</Button>
      </div>
    </Card>
  )
}

/** Pages whose Project differs from their parent's, listed only to someone who can repair them, one page at a time. */
function ConflictsCard({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const conflicts = useQuery(queries.docConflicts(workspaceId))
  const space = useQuery(queries.space(workspaceId))
  const { confirm, dialog } = useConfirm()
  const [failed, setFailed] = useState(false)
  if (!conflicts.data || conflicts.data.length === 0) return null
  const projectName = (projectId: string | null) =>
    projectId ? (space.data?.projects.find((project) => project.id === projectId)?.name ?? t('docs.move.repair.someProject')) : t('docs.home.projects.none')
  /** PFI-074 #7: a repair says what it will do (which pages, which project) and runs only once confirmed. */
  async function confirmRepair(item: DocProjectConflict, action: 'ADOPT_PARENT_PROJECT' | 'DETACH') {
    const values = { title: item.title || t('docs.untitled'), parent: item.parentTitle, count: String(item.subtreeSize), project: projectName(item.parentProjectId), own: projectName(item.projectId) }
    const ok = await confirm({
      title: t('docs.move.repair.confirmTitle'),
      body: action === 'ADOPT_PARENT_PROJECT' ? t('docs.move.repair.confirmAdopt', values) : t('docs.move.repair.confirmDetach', values),
      confirmLabel: action === 'ADOPT_PARENT_PROJECT' ? t('docs.move.repair.adopt') : t('docs.move.repair.detach'),
      tone: 'primary',
    })
    if (ok) await repair(item.id, item.parentId, action)
  }
  async function repair(id: string, parentId: string, action: 'ADOPT_PARENT_PROJECT' | 'DETACH') {
    setFailed(false)
    try {
      await api.repairDocProjectConflict(id, { parentId, action })
    } catch {
      setFailed(true)
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.docConflicts(workspaceId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.all.docHome(workspaceId) }),
    ])
  }
  return (
    <Card title={t('docs.move.repair.title')}>
      <p className="hint">{t('docs.move.repair.lead')}</p>
      {failed ? <p className="board-error" role="alert">{t('docs.move.failed')}</p> : null}
      <ul className="doc-home-list">
        {conflicts.data.map((item) => (
          <li key={item.id}>
            <Link to={docLink(item.id)}>{item.title || t('docs.untitled')}</Link>
            <small className="hint">{t('docs.move.repair.under', { parent: item.parentTitle })}</small>
            {item.canAdopt ? <button type="button" className="link-button" onClick={() => void confirmRepair(item, 'ADOPT_PARENT_PROJECT')}>{t('docs.move.repair.adopt')}</button> : null}
            <button type="button" className="link-button" onClick={() => void confirmRepair(item, 'DETACH')}>{t('docs.move.repair.detach')}</button>
          </li>
        ))}
      </ul>
      {dialog}
    </Card>
  )
}

/**
 * Coming back to the home from a page (back button, or the page's own link) lands where the person was: the scroll
 * position of the screen is kept for this tab, per Workspace and scope, and restored once the cards have answered.
 */
function useKeepScroll(key: string, root: React.RefObject<HTMLElement | null>) {
  const loading = useIsFetching() > 0
  const restored = useRef(false)
  useEffect(() => {
    const scroller = root.current?.closest<HTMLElement>('.project-page') ?? root.current?.closest<HTMLElement>('.page-scroll')
    if (!scroller) return
    const save = () => { try { sessionStorage.setItem(key, String(scroller.scrollTop)) } catch { /* private window */ } }
    scroller.addEventListener('scroll', save, { passive: true })
    return () => scroller.removeEventListener('scroll', save)
  }, [key, root])
  useEffect(() => {
    if (loading || restored.current) return
    restored.current = true
    const scroller = root.current?.closest<HTMLElement>('.project-page') ?? root.current?.closest<HTMLElement>('.page-scroll')
    let saved = 0
    try { saved = Number(sessionStorage.getItem(key) ?? 0) } catch { /* private window */ }
    if (scroller && saved > 0) scroller.scrollTop = saved
  }, [key, loading, root])
}

/** The page of `/docs` and of a Project's Docs tab when no page is open. */
export function DocHome({ workspaceId, projectId, checkingDraft, draftTick, onNew, onContinueDraft, onDiscardDraft, onMore, header }: {
  workspaceId: string
  projectId: string | null
  checkingDraft: boolean
  /** Counts changes of the kept drafts, so the card looks again. */
  draftTick: number
  onNew: () => void
  onContinueDraft: (found: FoundNewDocDraft) => void
  onDiscardDraft: (found: FoundNewDocDraft) => void
  onMore: () => void
  header: ReactNode
}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const userId = useSession().data?.id
  const create = useCreateIfAvailable()
  const role = useWorkspaceRole(workspaceId)
  const searchKey = userId ? `penfii.docHome.search:${userId}:${workspaceId}:${projectId ?? 'all'}` : null
  const [q, setQ] = useState('')
  useEffect(() => {
    if (!searchKey) return
    try { setQ(sessionStorage.getItem(searchKey) ?? '') } catch { /* private window */ }
  }, [searchKey])
  const root = useRef<HTMLDivElement>(null)
  useKeepScroll(`penfii.docHome.scroll:${workspaceId}:${projectId ?? 'all'}`, root)
  function changeSearch(value: string) {
    setQ(value)
    if (searchKey) {
      try { sessionStorage.setItem(searchKey, value) } catch { /* private window */ }
    }
  }
  // PFI-077 #5: a project home the person can no longer read (removed from the project, or it was deleted) is one
  // state of its own, not a set of failing cards. The server answers 404 for both and says nothing more.
  const scope = useQuery({ ...queries.docHome(workspaceId, projectId), enabled: projectId !== null })
  const lost = projectId !== null && scope.isError && isNotFound(scope.error)
  function search(event: FormEvent) {
    event.preventDefault()
    const text = q.trim()
    if (!text) return
    const query = projectId && !valueOf(text, 'project') ? setKey(text, 'project', projectId) : text
    void navigate(`/w/${workspaceId}/search?${new URLSearchParams({ q: query, tab: 'doc' })}`)
  }
  if (lost) {
    return (
      <div className="doc-page doc-home" ref={root}>
        <EmptyState title={t('docs.home.lost.title')} body={t('docs.home.lost.body')}>
          <Link className="btn btn-secondary" to={`/w/${workspaceId}/docs`}>{t('docs.home.lost.allDocs')}</Link>
        </EmptyState>
      </div>
    )
  }
  return (
    <div className="doc-page doc-home" ref={root}>
      <header className="doc-home-head">
        <h1>{t('docs.home.title')}</h1>
        <div className="doc-home-actions">
          {/* M32: on the all-Docs home, someone who may create projects starts one here (the usual create flow). */}
          {!projectId && create && isWorkspaceManager(role) ? <Button variant="secondary" onClick={() => create('project')}>+ {t('docs.home.newProject')}</Button> : null}
          <Button disabled={checkingDraft} onClick={onNew}>{t('docs.new')}</Button>
        </div>
      </header>
      <form className="doc-home-search" role="search" onSubmit={search}>
        <input aria-label={t('docs.home.search')} placeholder={t('docs.home.search')} value={q} onChange={(event) => changeSearch(event.target.value)} />
        <Button type="submit" variant="secondary" disabled={!q.trim()}>{t('docs.home.searchGo')}</Button>
      </form>
      {header}
      <div className="doc-home-grid">
        <ConflictsCard workspaceId={workspaceId} />
        <DraftCard workspaceId={workspaceId} tick={draftTick} checking={checkingDraft} onContinue={onContinueDraft} onDiscard={onDiscardDraft} />
        <RecentCard workspaceId={workspaceId} projectId={projectId} />
        <FavoritesCard workspaceId={workspaceId} />
        <KeyDocsCard workspaceId={workspaceId} projectId={projectId} />
        <FeedCard workspaceId={workspaceId} projectId={projectId} onMore={onMore} />
        {projectId ? null : <ProjectsCard workspaceId={workspaceId} />}
      </div>
    </div>
  )
}

const FEED_KINDS: Array<DocActivityKind | null> = [null, 'CREATED', 'EDITED', 'COMMENTED', 'VERSION']

/** The full activity list: a kind filter and paging, newest first. */
export function DocFeedView({ workspaceId, projectId, kind, onKind, onBack }: { workspaceId: string; projectId: string | null; kind: DocActivityKind | null; onKind: (kind: DocActivityKind | null) => void; onBack: () => void }) {
  const { t } = useI18n()
  const feed = useInfiniteQuery({
    queryKey: queryKeys.all.docActivityFull(workspaceId, projectId, kind),
    initialPageParam: undefined as string | undefined,
    // An empty page that is not the end is followed (a few pages at most) before anything is shown as empty.
    queryFn: ({ pageParam }) => readFilled((cursor) => api.getDocActivity(workspaceId, { projectId: projectId ?? undefined, kind: kind ?? undefined, cursor, limit: 30 }), pageParam),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  })
  const items = feed.data?.pages.flatMap((page) => page.items) ?? []
  return (
    <div className="doc-page doc-home">
      <header className="doc-home-head">
        <h1>{t('docs.home.feed.title')}</h1>
        <Button variant="secondary" onClick={onBack}>{t('docs.home.feed.back')}</Button>
      </header>
      <div className="doc-home-filter" role="group" aria-label={t('docs.home.feed.title')}>
        {FEED_KINDS.map((k) => (
          <Button key={k ?? 'all'} variant={k === kind ? 'primary' : 'secondary'} aria-pressed={k === kind} onClick={() => onKind(k)}>
            {k ? t(`docs.home.filter.${k}` as 'docs.home.filter.CREATED') : t('docs.home.feed.all')}
          </Button>
        ))}
      </div>
      {feed.isError ? <QueryError query={feed} /> : null}
      {feed.isPending || feed.isFetchingNextPage ? <p className="hint" role="status">{t('loading')}</p> : null}
      {feed.isSuccess && items.length === 0 ? <p className="hint">{feed.hasNextPage ? t('docs.home.feed.olderOnly') : t('docs.home.feed.empty')}</p> : null}
      <ul className="doc-home-list">{items.map((item, index) => <FeedRow key={`${item.docId}:${item.kind}:${item.at}:${index}`} item={item} />)}</ul>
      {feed.hasNextPage ? <Button variant="secondary" disabled={feed.isFetchingNextPage} onClick={() => void feed.fetchNextPage()}>{t('docs.home.feed.loadMore')}</Button> : null}
    </div>
  )
}
