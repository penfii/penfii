import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { DocPlaceDialogs, type PlaceAction } from './DocPlaceMenu'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isAccessRefusal } from '../../ui/accessRefusal'
import type { DocPage } from '@penfii/contracts'
import { formatMessageTime } from '../../format'
import { api } from '../../api'
import { Button, EmptyState } from '../../design/ui'
import { AccessEnded } from '../../ui/AccessEnded'
import { Sheet } from '../../design/Sheet'
import { useDocAsidePanel } from './asidePreference'
import { useLocation, useNavigate } from 'react-router'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { useSession } from '../identity/useSession'
import { isArchived } from '../spaces/lifecycle'
import { DocAccessDialog } from './DocAccessDialog'
import { DocBanners } from './DocBanners'
import { DocDialogs } from './DocDialogs'
import { DocTopbar } from './DocTopbar'
import { useDocActions } from './useDocActions'
import { useOtherSave } from './useOtherSave'
import { useDocEditSession } from './useDocEditSession'
import { useDocConflict } from './useDocConflict'
import { useDocMoved } from './useDocMoved'
import { DocBackrefs } from './DocBackrefs'
import { DocComments } from './DocComments'
import { usePurgeDoc, useRestoreDoc } from './DocTrash'
import { DocSelectionTicket, useTicketFromDoc } from './ticketFromDoc'
import { useHistoryAddress } from '../history/historyAddress'
import { withTexts } from '../../i18n/withTexts'
import { UnsavedBlocker } from '../../ui/UnsavedBlocker'
import { ResizablePanel } from '../../shell/ResizablePanel'
import { useScopeLabel } from './useScopeLabel'
import { DocMarkdown, headingTargetId, scrollToHeading } from './DocMarkdown'
import { HoldReadingPlace } from './HoldReadingPlace'
import { ownEditDraft } from './editDraft'
import { markdownHeadings, parseRefs } from '../../markdown/excerpt'
import type { HeadingEntry } from '../../markdown/plugins'
import { useDocLive } from './docLive'
import { quoted, useRevealTarget } from './revealTarget'
import './docReading.css'
import { CountedInput } from '../../ui/countedInput'
import { DOC_TITLE_MAX } from '../../ui/fieldLimits'

// Only an editing session loads the editor.
const DocEditor = lazy(() => import('./DocEditor'))
// The history window brings the comparison with it.
const DocHistory = lazy(() => withTexts(() => import('./DocHistory'), 'DocHistory')().then((module) => ({ default: module.DocHistory })))

/** The draft of one editing session. It lives in the browser until Save. */

/**
 * Whether a draft's title is the person's own writing, and so may be shown where nothing of the page may: it differs from
 * every saved title known. With none to compare with it is taken as unchanged.
 */
function changedTitle(title: string, ...saved: Array<string | undefined>): boolean {
  const known = saved.filter((value) => value !== undefined)
  return title.trim() !== '' && known.length > 0 && !known.includes(title)
}

/**
 * One page. Read: the saved document with Edit, Create Version and History. Edit: a draft with Save
 * and Cancel. Save replaces the saved document and creates no Version; Create Version freezes the
 * saved document into History; Restore only loads a Version into a new draft.
 */
export function DocPageView({
  workspaceId,
  docId,
  startEditing = false,
  onEditStarted,
  target,
  scopeProjectId,
}: {
  workspaceId: string
  docId: string
  /** The Project whose tab shows the page (`null`: the all-docs screen has none; leave out for no scope check). */
  scopeProjectId?: string,
  /** Open straight into editing (a page that was just created). */
  startEditing?: boolean
  /** Called once that request was carried out, so the address stops asking for it. */
  onEditStarted?: () => void
  /** What a link pointed at in the page: a file of its body or a comment. */
  target?: { file: string | null; comment: string | null }
}) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const signedIn = useSession()
  const viewer = signedIn.data?.id
  const aside = useDocAsidePanel(signedIn.data?.id ?? '')
  // Move, Delete or a refused copy asked for from the More menu (PR-25).
  const [placeAction, setPlaceAction] = useState<PlaceAction>(null)
  const page = useQuery({ ...queries.doc(docId), retry: false })
  // A page that can no longer be read leaves the tree too (SI-04), not only the main area.
  // Refused now, or refused and being asked again: a refusal empties the query but not the time it was last read.
  // A passing error after the refusal does not end it: only an answer does.
  const refused = (page.isError && isAccessRefusal(page.error)) || (page.data === undefined && page.dataUpdatedAt > 0)
  const gone = page.isError && isAccessRefusal(page.error)
  useEffect(() => {
    if (gone) void queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) })
  }, [gone, queryClient, workspaceId])
  // Other people's saved changes (and the loss of the page) reach this page while it is open, read or being edited.
  useDocLive(docId, workspaceId)
  // A page in the trash is read-only here; restoring it or erasing it for good is asked for in its banner.
  const navigate = useNavigate()
  const restoreFlow = useRestoreDoc(workspaceId)
  const purgeFlow = usePurgeDoc(workspaceId, () => void navigate(`/w/${workspaceId}/docs`))
  const moved = useDocMoved(workspaceId, docId, page.data)
  const scopeProject = page.data?.projects?.find((project) => project.id === page.data?.scopeProjectId)
  const sharedWith = useScopeLabel(workspaceId, { visibility: page.data?.visibility ?? 'WORKSPACE', projectId: page.data?.scopeProjectId ?? null, teamId: page.data?.scopeTeamId ?? null }, scopeProject?.name)
  // For whether the page's Project is archived, where its comments take no writes.
  const space = useQuery(queries.space(workspaceId))
  // The page's answer says where its Projects stand; the space list, which changes sooner, has no Project in the trash.
  const inProjects = [page.data?.projectId, page.data?.scopeProjectId].flatMap((id) => (id ? [id] : []))
  const stands = page.data?.projects ?? []
  const projectTrashed = stands.some((project) => project.state === 'TRASHED')
  const projectClosed = projectTrashed || stands.some((project) => project.state === 'ARCHIVED') || inProjects.some((id) => isArchived(space.data?.projects.find((project) => project.id === id)))
  // A Project archived, trashed or given back while the page is open: the page is read again, so that what it offers follows.
  const listed = space.data ? inProjects.map((id) => { const found = space.data.projects.find((project) => project.id === id); return found ? (isArchived(found) ? 'archived' : 'open') : 'missing' }).join() : null
  const listedBefore = useRef<{ docId: string; listed: string } | null>(null)
  useEffect(() => {
    if (listed === null || page.data === undefined) return
    const before = listedBefore.current
    listedBefore.current = { docId, listed }
    if (before && before.docId === docId && before.listed !== listed) void queryClient.invalidateQueries({ queryKey: queryKeys.doc(docId) })
  }, [docId, listed, page.data, queryClient])
  // Opening a page I can read is noted in my own history once per open (the page itself is not touched).
  // A page in the trash, or of a Project in the trash, is not noted: the server refuses it until it is restored.
  const opened = page.isSuccess && !page.data.trash && !projectTrashed
  useEffect(() => {
    if (!opened) return
    void Promise.resolve().then(() => api.recordDocView(docId)).catch(() => undefined)
  }, [docId, opened])
  // The saved title as last read, kept to compare a draft's title with once the page itself is gone from the cache.
  const [lastRead, setLastRead] = useState<string>()
  if (page.data && page.data.title !== lastRead) setLastRead(page.data.title)
  const history = useHistoryAddress()
  const panelTicket = new URLSearchParams(useLocation().search).get('panel')?.startsWith('ticket') === true
  const [accessOpen, setAccessOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const actions = useDocActions(workspaceId, docId, page.data, setNotice)
  const other = useOtherSave(docId, setNotice)
  const topbar = useRef<HTMLDivElement>(null)
  const session = useDocEditSession({ workspaceId, docId, page, refused, viewer, startEditing, onEditStarted, topbar, other, setNotice })
  const { editing, titleDraft, setTitleDraft, draft, setUploads, problem, markers, dirty, beginEdit, save, finish, canSave } = session
  const conflict = useDocConflict({ workspaceId, docId, session, other, setNotice })
  const { changeDraft } = conflict

  // The editor's tools stay under the top bar while the page scrolls (CC-10); the bar is taller when its actions wrap.
  useEffect(() => {
    const bar = topbar.current
    const pageEl = bar?.parentElement
    if (!bar || !pageEl || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => pageEl.style.setProperty('--doc-topbar-h', `${String(bar.offsetHeight)}px`))
    observer.observe(bar)
    return () => observer.disconnect()
  }, [page.isSuccess])

  const headingPrefix = `doc-${docId}-`
  const savedMd = page.data?.contentMd ?? ''
  const contentRef = useRef<HTMLDivElement>(null)
  const makeTicket = useTicketFromDoc({ id: docId, title: page.data?.title ?? '', projectId: page.data?.projectId ?? null, scopeProjectId: page.data?.scopeProjectId ?? null })
  const headings = useMemo(() => markdownHeadings(savedMd, headingPrefix), [savedMd, headingPrefix])
  const fileId = target?.file?.toLowerCase()
  const hasFile = !editing && fileId && parseRefs(savedMd).some((ref) => ref.kind === 'file' && ref.id === fileId)
  useRevealTarget(hasFile ? `.doc-content [data-file-id="${quoted(fileId)}"]` : null)
  // A link to a heading of this page (`?doc=<id>#slug`, or the page reloaded with its hash) opens at that heading.
  const { hash } = useLocation()
  const anchorId = !editing && page.isSuccess && !hasFile && !target?.comment ? headingTargetId(headingPrefix, hash) : null
  useRevealTarget(anchorId ? `.doc-content [id="${quoted(anchorId)}"]` : null)

  if (page.isPending && !refused) return <p className="hint doc-page" role="status">{t('loading')}</p>
  // A page that was read stays on screen when a later read fails for a passing reason (the network, the server); one the
  // person may no longer read (deleted, access taken away) is never shown from what was cached.
  if (refused || page.data === undefined) {
    // M53/SI-04: access ended (or the page went) while the person may have been writing. Their own draft, kept in this
    // browser, is shown read-only to copy; of the page itself nothing more (its saved title included) is shown.
    const own = refused && viewer ? ownEditDraft(viewer, docId) : null
    if (own) {
      const texts = [
        ...(changedTitle(own.title, own.baseTitle, lastRead) ? [{ part: 'title' as const, text: own.title, kept: true }] : []),
        { part: 'body' as const, text: own.markdown, kept: true },
      ]
      return (
        <div className="doc-page">
          <AccessEnded title={t('docs.unavailable.title')} body={t('docs.unavailable.ended')} texts={texts} />
        </div>
      )
    }
    return (
      <div className="doc-page">
        <EmptyState title={t('docs.unavailable.title')} body={refused ? t('docs.unavailable.body') : t('docs.loadError')} />
      </div>
    )
  }
  const data = page.data
  const user = signedIn.data
  const canEdit = data.rights.edit
  const trash = data.trash
  const versionLine =
    data.latestVersionNo === null
      ? t('docs.version.none')
      : `${t('docs.version.latest', { no: String(data.latestVersionNo) })} · ${data.hasUnversionedChanges ? t('docs.version.pending') : t('docs.version.upToDate')}`

  return (
    <article className={data.fullWidth === true ? 'doc-page is-wide' : 'doc-page'}>
      <DocTopbar
        topbar={topbar} data={data} workspaceId={workspaceId} scopeProjectId={scopeProjectId} session={session} actions={actions} aside={aside}
        setAccessOpen={setAccessOpen} onHistory={() => history.open()} setPlaceAction={setPlaceAction}
      />
      <div className="doc-body">
      <div className="doc-column">
      <div className="doc-head">
        {data.visibility === 'RESTRICTED' ? <span role="img" aria-label={t('docs.restricted')}>🔒</span> : null}
        {editing ? (
          <CountedInput
            limit={DOC_TITLE_MAX}
            className="doc-title-input"
            aria-label={t('docs.title')}
            aria-invalid={!titleDraft.trim()}
            aria-describedby="doc-edit-status"
            autoFocus={!editing.title}
            placeholder={t('docs.title.placeholder')}
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
          />
        ) : (
          <h1 className={['doc-title', data.title ? '' : 'is-untitled'].filter(Boolean).join(' ')}>{data.title || t('docs.untitled')}</h1>
        )}
      </div>
      {editing ? null : (
        <div className="doc-head">
          <span className="doc-meta">
            <span className="doc-badge" title={t('docs.access.visibility')}>{t('docs.access.visibility')}: {sharedWith}</span>
            <span className="doc-status">{versionLine}</span>
          </span>
        </div>
      )}
      <DocBanners
        data={data} workspaceId={workspaceId} docId={docId} viewer={viewer} scopeProjectId={scopeProjectId} session={session} conflict={conflict}
        notice={notice} moved={moved} restoreFlow={restoreFlow} purgeFlow={purgeFlow}
        closedBy={projectTrashed ? 'trashed' : projectClosed ? 'archived' : null}
      />
      {!editing && canEdit && !savedMd.trim() ? (
        <EmptyState title={t('docs.empty.title')} body={t('docs.empty.body')}>
          <Button onClick={() => void beginEdit()}>{t('docs.empty.start')}</Button>
        </EmptyState>
      ) : null}
      {!editing && !canEdit && !savedMd.trim() ? <EmptyState title={t('docs.empty.title')} body={t('docs.empty.readerBody')} /> : null}
      {editing && canEdit ? (
        <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}>
          <DocEditor
            key={editing.seed}
            docId={docId}
            workspaceId={workspaceId}
            value={draft}
            onChange={changeDraft}
            marks={markers}
            invalidateOffers={problem === 'conflict'}
            autoFocus={editing.title.trim().length > 0}
            // Writing goes on while a save is on its way: what was sent becomes the saved state, later typing stays unsaved (M39).
            onSubmit={() => { if (canSave) void save(true) }}
            initialCaret={editing.caret}
            onCancel={finish}
            onUploadsChange={setUploads}
          />
        </Suspense>
      ) : (
        <div className="doc-content" ref={contentRef} tabIndex={-1}><HoldReadingPlace source={savedMd}><DocMarkdown workspaceId={workspaceId} source={savedMd} context="document" headingIdPrefix={headingPrefix} /></HoldReadingPlace></div>
      )}
      {editing ? null : <DocSelectionTicket containerRef={contentRef} onCreate={(text) => void makeTicket({ selection: text })} />}
      {user && !trash ? (
        <DocComments workspaceId={workspaceId} docId={docId} userId={user.id} canManage={data.myRole === 'MANAGER'} refreshTick={0} onMakeTicket={editing ? undefined : (comment) => makeTicket({ comment })} projectArchived={projectClosed} projectTrashed={projectTrashed} />
      ) : null}
      </div>
      {editing || aside.collapsed || aside.asSheet ? null : <DocAside items={headings} page={data} workspaceId={workspaceId} sharedWith={sharedWith} locale={locale} onClose={() => aside.setCollapsed(true)} />}
      <Sheet open={!editing && aside.asSheet && aside.sheetOpen} title={t('docs.aside.info')} onClose={() => aside.setSheetOpen(false)}>
        <DocAside items={headings} page={data} workspaceId={workspaceId} sharedWith={sharedWith} locale={locale} inSheet onNavigate={() => aside.setSheetOpen(false)} />
      </Sheet>
      </div>
      {restoreFlow.dialogs}
      {purgeFlow.dialogs}
      <DocAccessDialog open={accessOpen} page={data} workspaceId={workspaceId} onClose={() => setAccessOpen(false)} />
      {/* A Ticket open over the page has its own history in the same address. */}
      {history.record === null || panelTicket ? null : (
        <Suspense fallback={null}>
          <DocHistory
            page={data}
            workspaceId={workspaceId}
            address={history}
            restoreBlocked={editing !== null || (viewer !== undefined && ownEditDraft(viewer, docId) !== null)}
            draftKept={() => viewer !== undefined && ownEditDraft(viewer, docId) !== null}
            onRestore={actions.restore}
            onCreateVersion={actions.createVersion}
            creating={actions.versioning}
          />
        </Suspense>
      )}
      {/* Mounted only while there is something to lose: a router has room for one blocker, and the Ticket form beside a Doc has its own. */}
      {/* "Discard" drops this tab's draft and ends the edit: an open editor would write it again (PFI-307). */}
      {dirty ? <UnsavedBlocker kept active onSave={save} onLeave={session.leaveEditing} /> : null}
      <DocDialogs
        page={data} session={session} conflict={conflict} actions={actions}
      />
      <DocPlaceDialogs workspaceId={workspaceId} page={data} scopeProjectId={scopeProjectId} action={placeAction} onDone={() => setPlaceAction(null)} />
    </article>
  )
}

/** The right column of frame 3.1: the outline and what the page says about itself. */
function DocAside({ items, page, workspaceId, sharedWith, locale, inSheet = false, onNavigate, onClose }: { items: HeadingEntry[]; page: DocPage; workspaceId: string; sharedWith: string; locale: string; inSheet?: boolean; onNavigate?: () => void; onClose?: () => void }) {
  const { t } = useI18n()
  const people = useQuery(queries.people(workspaceId))
  const author = people.data?.find((person) => person.userId === page.createdBy)?.displayName
  const content = (
    <>
      {items.length > 0 ? (
        <section>
          <h2>{t('docs.aside.outline')}</h2>
          <ul className="doc-outline">
            {items.map((item) => (
              <li key={item.id} style={{ paddingInlineStart: `${String((item.level - 1) * 12)}px` }}>
                <button type="button" onClick={() => { onNavigate?.(); const heading = document.getElementById(item.id); if (heading) scrollToHeading(heading) }}>{item.text}</button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {page.trash ? null : <DocBackrefs docId={page.id} workspaceId={workspaceId} />}
      <section>
        <h2>{t('docs.aside.info')}</h2>
        <dl className="doc-facts">
          {author ? <div><dt>{t('docs.aside.author')}</dt><dd>{author}</dd></div> : null}
          <div><dt>{t('docs.aside.updated')}</dt><dd>{formatMessageTime(page.updatedAt, locale)}</dd></div>
          <div><dt>{t('docs.access.visibility')}</dt><dd>{sharedWith}</dd></div>
        </dl>
      </section>
    </>
  )
  if (inSheet) return <aside id="doc-aside" className="doc-aside is-sheet" aria-label={t('docs.aside.info')}>{content}</aside>
  // Beside the page the panel is as wide as the person drags it (PFI-089); dragged past its narrowest it folds away (PFI-086).
  return (
    <ResizablePanel
      id="doc-aside"
      className="doc-aside"
      ariaLabel={t('docs.aside.info')}
      label={t('docs.aside.resize')}
      resetLabel={t('layout.resetWidth')}
      name="docInfo"
      min={DOC_ASIDE_MIN}
      max={DOC_ASIDE_MAX}
      fallback={DOC_ASIDE_DEFAULT}
      room={docAsideRoom}
      onClose={onClose}
    >
      {content}
    </ResizablePanel>
  )
}

/** The info panel's widths (CSS px): 280 as before, at least the facts' label and value, at most a third of a wide window. */
const DOC_ASIDE_MIN = 224
const DOC_ASIDE_DEFAULT = 280
const DOC_ASIDE_MAX = 480
const docAsideRoom = () => Math.round(window.innerWidth / 3)
