import { Suspense, lazy, useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Link, useParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { DocContent, Ticket } from '@penfii/contracts'
import { Button, Tabs } from '../../design/ui'
import { ResizeHandle, type PaneControls } from '../../shell/ResizeHandle'
import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { ActivityTab } from './ActivityTab'
import { useTicketScroll } from './useTicketScroll'
import { ConflictBanner } from './ConflictBanner'
import { DependenciesSection } from './DependenciesSection'
import { HierarchySection } from './HierarchySection'
import { TrashTicketButton } from '../admin/TrashTicketButton'
import { ArchiveTicketButton } from './ArchiveTicketButton'
import { OpenChildrenNote, ParentArchivedNote } from './ParentNotices'
import { ReferencedBy } from '../docs/ReferencedBy'
import { messageHref } from '../conversations/messageHref'
import { HistoryTab } from './HistoryTab'
import { ScheduleSection } from './PlanFields'
import { SavedButtons } from '../personal/SavedButtons'
import { Sheet, SheetRow } from '../../design/Sheet'
import { useIsMobile } from '../../design/useIsMobile'
import { WatchButton } from '../attention/WatchButton'
import { TicketPlanning, TicketProperties } from './TicketProperties'
import { useProjectContext } from './useProjectContext'
import type { ProjectContext } from './projectContext'
import { descriptionText, formatDue, isPriority } from './ticketModel'
import { ticketDescriptionToDocContent } from './ticketDescriptionContent'
import { FileDropZone } from '../files/FileDropZone'
import { TicketAttachments, type TicketAttachmentHandle } from './TicketAttachments'
import { useTicketEditor } from './useTicketEditor'
import { TicketTitle } from './TicketTitle'
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon } from '../../design/icons'
import { TicketActionsMenu } from './TicketActionsMenu'
import { useClipboardCopy } from '../../ui/clipboard'

/** Below this panel width Favorite, Later and Pin fold into one More menu; Watch and Previous / Next stay. */
const NARROW_PANEL = 600
const TicketDescriptionEditor = lazy(() => import('./TicketDescriptionEditor').then((module) => ({ default: module.TicketDescriptionEditor })))
const TicketDescriptionRead = lazy(() => import('./TicketDescriptionEditor').then((module) => ({ default: module.TicketDescriptionRead })))
// The comment box and list use the rich text editor (tiptap), which stays out of the first load like the description editor.
const CommentList = lazy(() => import('./CommentsTab').then((module) => ({ default: module.CommentList })))
const CommentComposer = lazy(() => import('./CommentsTab').then((module) => ({ default: module.CommentComposer })))

/** True while the element is narrower than `limit`; a DOM without ResizeObserver counts as wide. */
function useNarrowWidth(ref: React.RefObject<HTMLElement | null>, limit: number): boolean {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < limit))
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, limit])
  return narrow
}

type TabId = 'comments' | 'activity' | 'history'

/**
 * Ticket detail beside the Board. The Board stays visible and the panel is addressed by the URL,
 * so the back button, a shared link and a refresh all return to the same Ticket.
 */
export function TicketPanel({ ticketId, onClose, onOpenTicket, pane }: { ticketId: string; onClose: () => void; onOpenTicket: (id: string) => void; pane?: PaneControls }) {
  const { t } = useI18n()
  const ticketQuery = useQuery(queries.ticket(ticketId))
  const projectId = ticketQuery.data?.projectId ?? ''
  const { board, context: projectContext } = useProjectContext(projectId)
  const enabled = projectId.length > 0

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // Escape in a dialog opened from the panel (the description's reference picker) closes that dialog only.
    if (event.target instanceof Element && event.target.closest('dialog[open]')) return
    if (event.key === 'Escape' && !event.defaultPrevented) onClose()
  }

  let content
  if (ticketQuery.isPending || (enabled && board.isPending)) {
    content = <p className="hint" role="status">{t('work.panel.loading')}</p>
  } else if (ticketQuery.isError) {
    content = isApiError(ticketQuery.error) && ticketQuery.error.status === 404
      ? <p className="hint" role="alert">{t('work.panel.notFound')}</p>
      : (
        <p className="hint" role="alert">
          {t('work.panel.error')} <Button variant="secondary" onClick={() => void ticketQuery.refetch()}>{t('work.panel.retry')}</Button>
        </p>
      )
  } else if (board.isError) {
    content = (
      <p className="hint" role="alert">
        {t('work.panel.error')} <Button variant="secondary" onClick={() => void board.refetch()}>{t('work.panel.retry')}</Button>
      </p>
    )
  } else if (!projectContext) {
    content = <p className="hint" role="status">{t('work.panel.loading')}</p>
  } else {
    const ctx = projectContext
    content = <TicketBody key={ticketQuery.data.id} ticket={ticketQuery.data} ctx={ctx} onClose={onClose} onOpenTicket={onOpenTicket} />
  }

  return (
    <aside className="detail-panel ticket-panel" aria-label={t('work.panel.label')} onKeyDown={onKeyDown}>
      {pane ? <ResizeHandle pane={pane} label={t('work.panel.resize')} resetLabel={t('layout.resetWidth')} /> : null}
      {ticketQuery.isSuccess ? content : (
        <div className="ticket-scroll">
          <div className="ticket-panel-head">
            <div className="head-cluster">
              <button type="button" className="btn btn-ghost panel-back" onClick={onClose}>← {t('work.panel.back')}</button>
            </div>
            <button type="button" className="icon-button panel-close" aria-label={t('work.panel.close')} onClick={onClose}><CloseIcon /></button>
          </div>
          {content}
        </div>
      )}
    </aside>
  )
}

/** The previous and next Ticket that share this one's parent and kind, in key order. */
function SiblingNav({ ticket, ctx, onOpen }: { ticket: Ticket; ctx: ProjectContext; onOpen: (id: string) => void }) {
  const { t } = useI18n()
  const siblings = ctx.board.columns
    .flatMap((column) => column.tickets)
    .filter((item) => item.parentId === ticket.parentId && item.hierarchyKind === ticket.hierarchyKind)
    .sort((a, b) => a.key.localeCompare(b.key))
  const index = siblings.findIndex((item) => item.id === ticket.id)
  if (index < 0 || siblings.length < 2) return null
  const previous = index > 0 ? siblings[index - 1] : null
  const next = index < siblings.length - 1 ? siblings[index + 1] : null
  const prevLabel = t('work.panel.prev', { key: previous ? previous.key : '—' })
  const nextLabel = t('work.panel.next', { key: next ? next.key : '—' })
  return (
    <span className="ticket-siblings" role="group" aria-label={t('work.panel.siblings')}>
      <button type="button" className="icon-button" aria-label={prevLabel} title={prevLabel} disabled={!previous} onClick={() => previous && onOpen(previous.id)}><ChevronLeftIcon /></button>
      <button type="button" className="icon-button" aria-label={nextLabel} title={nextLabel} disabled={!next} onClick={() => next && onOpen(next.id)}><ChevronRightIcon /></button>
    </span>
  )
}

/** On a phone the State is chosen from a bottom sheet instead of a native menu. */
function StatusSheet({ states, currentId, disabled, onPick }: { states: Array<{ id: string; name: string; position: number }>; currentId: string; disabled: boolean; onPick: (id: string) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const current = states.find((state) => state.id === currentId)
  return (
    <>
      <button type="button" className="btn btn-secondary ticket-status-button" disabled={disabled} aria-haspopup="dialog" aria-label={t('work.panel.status')} onClick={() => setOpen(true)}>{current?.name ?? '—'} <span aria-hidden="true">▾</span></button>
      <Sheet open={open} title={t('work.panel.status')} onClose={() => setOpen(false)}>
        {[...states].sort((a, b) => a.position - b.position).map((state) => (
          <SheetRow key={state.id} selected={state.id === currentId} onClick={() => { setOpen(false); if (state.id !== currentId) onPick(state.id) }}>{state.name}</SheetRow>
        ))}
      </Sheet>
    </>
  )
}

/** The panel's top bar: key (click to copy), State, sibling navigation, watch and saved buttons. */
function TicketHead({ ticket, ctx, workspaceId, busy, stateName, titleHidden, toTop, onStatus, onClose, onOpenTicket }: {
  ticket: Ticket
  ctx: ProjectContext
  workspaceId: string
  busy: boolean
  stateName: string
  titleHidden: boolean
  toTop: () => void
  onStatus: (statusId: string) => void
  onClose: () => void
  onOpenTicket: (id: string) => void
}) {
  const { t } = useI18n()
  // An archived Ticket is read-only for everyone.
  const canEdit = ctx.board.canEdit && !ticket.archivedAt
  const mobile = useIsMobile()
  const [copied, setCopied] = useState(false)
  const clipboard = useClipboardCopy()
  const headRef = useRef<HTMLElement>(null)
  const narrow = useNarrowWidth(headRef, NARROW_PANEL)

  async function copyKey() {
    if (!(await clipboard.copy(ticket.key))) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <>
      <header ref={headRef} className="ticket-panel-head">
        <div className="head-cluster">
          <button type="button" className="btn btn-ghost panel-back" onClick={onClose}>← {t('work.panel.back')}</button>
          <div className="ticket-id">
            <span className={`kind-chip kind-${ticket.hierarchyKind.toLowerCase()}`}>{t(`work.kind.${ticket.hierarchyKind}`)}</span>
            <button type="button" className="key-button" onClick={() => void copyKey()} title={t('work.panel.keyCopy')}>
              {copied ? t('work.panel.keyCopied') : ticket.key}
            </button>
            {mobile ? (
              <StatusSheet states={ctx.board.states} currentId={ticket.statusId} disabled={!canEdit || busy} onPick={onStatus} />
            ) : (
              <select className="ticket-status" aria-label={t('work.panel.status')} value={ticket.statusId} disabled={!canEdit || busy} onChange={(event) => onStatus(event.target.value)}>
                {ctx.board.states.map((state) => <option key={state.id} value={state.id}>{state.name}</option>)}
              </select>
            )}
          </div>
          {titleHidden ? (
            <button type="button" className="compact-title" title={ticket.title} onClick={toTop}>
              <span className="compact-title-text">{ticket.title}</span>
              {stateName ? <span className="state-chip">{stateName}</span> : null}
            </button>
          ) : null}
        </div>
        <div className="ticket-head-tools">
          {mobile ? null : <SiblingNav ticket={ticket} ctx={ctx} onOpen={onOpenTicket} />}
          {narrow && !mobile ? (
            <>
              <span className="ticket-saved"><WatchButton kind="TICKET" targetId={ticket.id} /></span>
              <TicketActionsMenu workspaceId={workspaceId} ticketId={ticket.id} projectId={ticket.projectId} />
            </>
          ) : (
            <span className="ticket-saved">
              <WatchButton kind="TICKET" targetId={ticket.id} />
              <SavedButtons workspaceId={workspaceId} ticketId={ticket.id} projectId={ticket.projectId} />
            </span>
          )}
          <button type="button" className="icon-button panel-close" aria-label={t('work.panel.close')} onClick={onClose}><CloseIcon /></button>
        </div>
      </header>
      {clipboard.fallback}
    </>
  )
}

/** The message shown for a failed edit or status change. */
function failureMessageKey(failure: NonNullable<ReturnType<typeof useTicketEditor>['failure']>) {
  switch (failure) {
    case 'unfinished': return 'work.move.unfinished'
    case 'notAllowed': return 'work.move.notAllowed'
    case 'moveConflict': return 'work.move.conflict'
    case 'blocked': return 'work.move.blocked'
    case 'blockedCanceled': return 'work.move.blockedCanceled'
    case 'parentArchived': return 'work.move.parentArchived'
    case 'move': return 'work.move.error'
    case 'invalidValue': return 'work.panel.invalidValue'
    case 'save':
    default: return 'work.panel.saveError'
  }
}

function TicketBody({ ticket, ctx, onClose, onOpenTicket }: { ticket: Ticket; ctx: ProjectContext; onClose: () => void; onOpenTicket: (id: string) => void }) {
  const { t, locale } = useI18n()
  const { workspaceId = '' } = useParams()
  // An archived Ticket is read-only for everyone.
  const canEdit = ctx.board.canEdit && !ticket.archivedAt
  const editor = useTicketEditor(ticket)
  const [tab, setTab] = useState<TabId>('comments')
  const [titleDraft, setTitleDraft] = useState(ticket.title)
  const [titleSaveFailed, setTitleSaveFailed] = useState(false)
  // Any other save (or a retry) starts by clearing the failure, which also ends the title's own failure note.
  useEffect(() => { if (!editor.failure) setTitleSaveFailed(false) }, [editor.failure])
  const lastTitle = useRef(ticket.title)
  const [descriptionResets, setDescriptionResets] = useState(0)
  const [propsOpen, setPropsOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const [commentView, setCommentView] = useState<{ total: number; shown: number } | null>(null)
  const onCommentView = useCallback((view: { total: number; shown: number }) => setCommentView(view), [])
  const sectionIds = ['ticket-description', 'ticket-attachments', 'ticket-children', 'ticket-deps', 'ticket-comments']
  const attachmentsRef = useRef<TicketAttachmentHandle>(null)
  const scroll = useTicketScroll(rootRef, ticket.id, sectionIds)
  const commentCount = useQuery(queries.ticketComments(ticket.id)).data?.length
  const attachmentCount = useQuery(queries.ticketAttachments(ticket.id)).data?.length
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const parentTicket = useQuery({
    ...queries.ticket(ticket.parentId ?? ''),
    enabled: ticket.parentId !== null,
  })

  // A title changed elsewhere replaces the field only while it has no edit of its own.
  useEffect(() => {
    setTitleDraft((draft) => (draft === lastTitle.current ? ticket.title : draft))
    lastTitle.current = ticket.title
  }, [ticket.title])

  const channel = ticket.channelId ? space.data?.channels.find((item) => item.id === ticket.channelId) : undefined
  const project = space.data?.projects.find((item) => item.id === ticket.projectId)

  const stateName = ctx.board.states.find((state) => state.id === ticket.statusId)?.name ?? ''
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView?.({ block: 'start' })
  const failureText = editor.failure ? t(failureMessageKey(editor.failure)) : ''
  // A failed title save is shown at the title with its own retry and cancel; the panel's general line would repeat it.
  const titleFailure = titleSaveFailed && editor.failure === 'save'

  return (
    <>
      <TicketHead
        ticket={ticket}
        ctx={ctx}
        workspaceId={workspaceId}
        busy={editor.busy}
        stateName={stateName}
        titleHidden={scroll.titleHidden}
        toTop={scroll.toTop}
        onStatus={(statusId) => void editor.changeStatus(statusId)}
        onClose={onClose}
        onOpenTicket={onOpenTicket}
      />
      <nav className="section-chips" aria-label={t('work.panel.sections')}>
        {[
          { id: 'ticket-description', label: t('work.field.description'), count: null },
          { id: 'ticket-attachments', label: t('work.attachments.title'), count: attachmentCount ?? null },
          ...(ticket.hierarchyKind === 'SUBTASK' ? [] : [{ id: 'ticket-children', label: t(ticket.hierarchyKind === 'EPIC' ? 'work.children.title.EPIC' : 'work.children.title.TASK'), count: ticket.childSummary.total }]),
          { id: 'ticket-deps', label: t('work.dep.title'), count: ticket.dependencies.blockedBy + ticket.dependencies.blocks },
          { id: 'ticket-comments', label: t('work.tab.comments'), count: commentCount ?? null },
        ].map((chip) => (
          <button key={chip.id} type="button" className={scroll.active === chip.id ? 'active' : undefined} aria-current={scroll.active === chip.id ? 'true' : undefined} onClick={() => jump(chip.id)}>
            {chip.label}{chip.count ? <span className="chip-count"> {chip.count}</span> : null}
          </button>
        ))}
      </nav>
      <div className="ticket-scroll">
      <div className="ticket-body" ref={rootRef} tabIndex={-1}>
      <div className="ticket-title-block">
      {ticket.archivedAt ? <p className="board-note" role="note">{t('archive.banner')}</p> : !canEdit ? <p className="board-note" role="note">{t('work.panel.readOnly')}</p> : null}
      <ParentArchivedNote ticket={ticket} parent={parentTicket.data} canManage={ctx.board.canManageWorkflow} onOpenTicket={onOpenTicket} />
      {ticket.hierarchyKind !== 'SUBTASK' && ctx.board.states.find((state) => state.id === ticket.statusId)?.category === 'DONE' ? <OpenChildrenNote summary={ticket.childSummary} /> : null}
      {editor.conflict ? (
        <ConflictBanner conflict={editor.conflict} ticket={ticket} ctx={ctx} busy={editor.busy} onReapply={() => {
          // The server stores the description in its canonical form, so the echo never equals the draft: a
          // description that went through starts the section over from what was saved.
          const description = editor.conflict !== null && 'description' in editor.conflict.patch
          void editor.reapply().then((ok) => { if (ok && description) setDescriptionResets((count) => count + 1) })
        }} onDiscard={() => {
          setTitleDraft(ticket.title)
          setDescriptionResets((count) => count + 1)
          editor.discard()
        }} />
      ) : null}
      {failureText && !titleFailure ? <p className="board-error" role="alert">{failureText}</p> : null}

      <TicketTitle
        title={ticket.title}
        canEdit={canEdit}
        draft={titleDraft}
        onDraft={setTitleDraft}
        onSave={(title) => editor.save({ title }).then((ok) => { setTitleSaveFailed(!ok); return ok })}
        failed={titleFailure}
        onDismissFailure={editor.clearFailure}
      />
      </div>

      <div className="ticket-columns">
        <div className={propsOpen ? 'ticket-side props-open' : 'ticket-side'}>
          <div className="prop-summary">
            {stateName ? <span className="state-chip">{stateName}</span> : null}
            {ticket.assigneeName ? <span>{ticket.assigneeName}</span> : null}
            {isPriority(ticket.priority) ? <span className={`priority-chip priority-${ticket.priority.toLowerCase()}`}>{t(`work.priority.${ticket.priority}`)}</span> : null}
            {ticket.dueOn ? <span className="ticket-due">{formatDue(ticket.dueOn, locale)}</span> : null}
            <button type="button" aria-expanded={propsOpen} onClick={() => setPropsOpen((open) => !open)}>{t('work.panel.allProps')}</button>
          </div>
          <TicketProperties ticket={ticket} ctx={ctx} canEdit={canEdit} busy={editor.busy} onSave={(patch) => void editor.save(patch)} onStatus={(statusId) => void editor.changeStatus(statusId)} />
          <div className="side-extra">
            <TicketPlanning ticket={ticket} ctx={ctx} canEdit={canEdit} busy={editor.busy} onPlan={(action) => void editor.perform(action)} />
            <ScheduleSection ticket={ticket} workspaceId={workspaceId} canManageProject={ctx.board.canManageWorkflow} canEdit={canEdit} busy={editor.busy} save={editor.save} />
          </div>
        </div>
        <div className="ticket-main">
          <FileDropZone className="ticket-file-surface" disabled={!canEdit} onFiles={(files) => attachmentsRef.current?.addFiles(files)}>
            <div id="ticket-description">
              <DescriptionSection key={`description-${String(descriptionResets)}`} ticket={ticket} canEdit={canEdit} busy={editor.busy} save={editor.save} conflicting={editor.conflict !== null} />
            </div>
            <TicketAttachments ref={attachmentsRef} ticket={ticket} canEdit={canEdit} canManageProject={ctx.board.canManageWorkflow} />
          </FileDropZone>
          <div id="ticket-children">
            <HierarchySection
              ticket={ticket}
              parent={parentTicket.data}
              ctx={ctx}
              canEdit={canEdit}
              busy={editor.busy}
              onSave={(patch) => void editor.save(patch)}
              onOpen={onOpenTicket}
            />
          </div>
          <div id="ticket-deps">
            <DependenciesSection ticket={ticket} ctx={ctx} onOpen={onOpenTicket} />
          </div>
          <TicketOriginLink ticket={ticket} workspaceId={workspaceId} />
          <ReferencedBy ticketId={ticket.id} workspaceId={workspaceId} />
          <section className="ticket-section" id="ticket-comments">
            <Tabs
              tabs={[
                { id: 'comments', label: t('work.tab.comments') },
                { id: 'activity', label: t('work.tab.activity') },
                { id: 'history', label: t('work.tab.history') },
              ]}
              value={tab}
              onChange={(id) => {
                setTab(id as TabId)
                window.requestAnimationFrame(() => jump('ticket-comments'))
              }}
            />
            <div className="tab-body" role="tabpanel">
              {tab === 'comments' ? <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}><CommentList ticketId={ticket.id} workspaceId={ticket.workspaceId} onView={onCommentView} /></Suspense> : null}
              {tab === 'activity' ? <ActivityTab ticketId={ticket.id} /> : null}
              {tab === 'history' ? <HistoryTab ticket={ticket} canEdit={canEdit} /> : null}
            </div>
          </section>
          <footer className="ticket-meta-foot">
            {project ? <Link to={`/w/${workspaceId}/projects/${project.id}/work`}>{project.name}</Link> : null}
            <span>{channel ? `#${channel.name}` : t('work.channel.project')}</span>
            <span>{t('work.field.created')} {formatStamp(ticket.createdAt, locale)}</span>
            {ctx.board.canManageWorkflow ? <ArchiveTicketButton ticketId={ticket.id} ticketKey={ticket.key} projectId={ticket.projectId} archived={Boolean(ticket.archivedAt)} /> : null}
            {ctx.board.canManageWorkflow ? <TrashTicketButton ticketId={ticket.id} ticketKey={ticket.key} projectId={ticket.projectId} onDone={onClose} /> : null}
          </footer>
        </div>
      </div>
      </div>
    </div>
      {scroll.scrolled || (tab === 'comments' && commentView && commentView.shown < commentView.total) ? (
        <div className="scroll-hint">
          {tab === 'comments' && commentView && commentView.shown < commentView.total ? <span>{t('work.comments.viewing', { total: String(commentView.total), shown: String(commentView.shown) })}</span> : <span />}
          {scroll.scrolled ? <button type="button" className="to-top" onClick={scroll.toTop}>↑ {t('work.panel.toTop')}</button> : null}
        </div>
      ) : null}
      {tab === 'comments' && !ticket.archivedAt ? <Suspense fallback={null}><CommentComposer ticketId={ticket.id} workspaceId={ticket.workspaceId} /></Suspense> : null}
    </>
  )
}

/** A click on a link or reference inside the description, or one that ends a text selection, is not a request to expand. */
function clickTogglesDescription(target: EventTarget): boolean {
  if (target instanceof Element && target.closest('a, button, [role="link"]')) return false
  return window.getSelection()?.isCollapsed ?? true
}

function DescriptionSection({
  ticket,
  canEdit,
  busy,
  save,
  conflicting,
}: {
  ticket: Ticket
  canEdit: boolean
  busy: boolean
  save: (patch: { description: unknown }) => Promise<boolean>
  conflicting: boolean
}) {
  const { t } = useI18n()
  const text = descriptionText(ticket.description)
  const savedContent = ticketDescriptionToDocContent(ticket.description)
  const savedContentKey = JSON.stringify(savedContent)
  const [draft, setDraft] = useState<DocContent | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [editorSeed, setEditorSeed] = useState(0)
  // Kept open while a conflict is unresolved so what was typed is never lost.
  const editing = draft !== null

  // A server echo that matches the saved blocks ends the edit session.
  useEffect(() => {
    setDraft((current) => current !== null && JSON.stringify(current) === savedContentKey ? null : current)
  }, [savedContentKey])

  async function commit() {
    if (draft === null) return
    if (JSON.stringify(draft) === JSON.stringify(savedContent)) {
      setDraft(null)
      return
    }
    const ok = await save({ description: draft })
    if (ok) setDraft(null)
  }

  const long = text.split('\n').length > 8 || text.length > 600
  const changeDraft = useCallback((next: DocContent) => setDraft(next), [])

  return (
    <section className="ticket-section description">
      <h3>{t('work.field.description')}</h3>
      {editing ? (
        <div className="description-edit">
          <Suspense fallback={<p className="hint">{t('loading')}</p>}>
            <TicketDescriptionEditor key={editorSeed} content={draft} workspaceId={ticket.workspaceId} projectId={ticket.projectId} onChange={changeDraft} editable={!busy} onCancel={() => { if (!conflicting) setDraft(null) }} onSave={() => void commit()} />
          </Suspense>
          <div className="dialog-actions">
            <Button type="button" variant="secondary" disabled={busy || conflicting} onClick={() => setDraft(null)}>{t('work.description.cancel')}</Button>
            <Button type="button" disabled={busy} onClick={() => void commit()}>{t('work.description.save')}</Button>
          </div>
        </div>
      ) : (
        <>
          <div className="ticket-description-read-row">
            {canEdit ? <Button type="button" variant="secondary" disabled={busy} onClick={() => { setEditorSeed((seed) => seed + 1); setDraft(savedContent) }}>{t('work.description.edit')}</Button> : null}
            {long ? <button type="button" className="more-button" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>{expanded ? t('work.less') : t('work.more')}</button> : null}
          </div>
          <div
            className={`ticket-description-read${long && !expanded ? ' clamped' : ''}${text ? '' : ' empty'}`}
            role={long ? 'button' : undefined}
            tabIndex={long ? 0 : undefined}
            aria-expanded={long ? expanded : undefined}
            aria-label={long ? t(expanded ? 'work.less' : 'work.more') : undefined}
            onClick={(event) => { if (long && clickTogglesDescription(event.target)) setExpanded((open) => !open) }}
            onKeyDown={(event) => { if (long && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); setExpanded((open) => !open) } }}
          >
            {text ? <Suspense fallback={<p className="hint">{text}</p>}><TicketDescriptionRead key={`${ticket.id}-${ticket.revisionNo}`} content={savedContent} workspaceId={ticket.workspaceId} /></Suspense> : <p className="description-view empty">{t('work.value.empty')}</p>}
          </div>
        </>
      )}
    </section>
  )
}

/**
 * The chat message the Ticket was made from. The server sends it only to someone who can read that message now, so
 * without it nothing is shown (no hint that there is one). The link opens the message itself, however old.
 */
function TicketOriginLink({ ticket, workspaceId }: { ticket: Ticket; workspaceId: string }) {
  const { t } = useI18n()
  const origin = ticket.origin
  if (!origin) return null
  return (
    <section className="referenced-by ticket-origin" aria-label={t('work.origin.title')}>
      <h3>{t('work.origin.title')}</h3>
      <Link to={messageHref(workspaceId, origin)}>
        {origin.threadRootId ? t('work.origin.openReply') : t('work.origin.open')}
      </Link>
    </section>
  )
}
