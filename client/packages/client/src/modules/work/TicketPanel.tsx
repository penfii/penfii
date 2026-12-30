import { useRecordVisit } from '../recent/useRecordVisit'
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { Link, useLocation, useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isAccessRefusal } from '../../ui/accessRefusal'
import type { Ticket, TicketAttachment } from '@penfii/contracts'
import { Button, Dialog, Tabs } from '../../design/ui'
import { ResizeHandle, type PaneControls } from '../../shell/ResizeHandle'
import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { isArchived } from '../spaces/lifecycle'
import { ActivityTab } from './ActivityTab'
import { useTicketScroll } from './useTicketScroll'
import { useChipInView } from './useChipInView'
import { ConflictBanner } from './ConflictBanner'
import { DependenciesSection } from './DependenciesSection'
import { HierarchySection } from './HierarchySection'
import { TrashTicketButton } from '../admin/TrashTicketButton'
import { ArchiveTicketButton } from './ArchiveTicketButton'
import { CopyTicketDialog } from './CopyTicketDialog'
import { MoveTicketDialog } from './MoveTicketDialog'
import { MirrorTicketDialog } from './MirrorTicketDialog'
import { MirrorSection } from './MirrorSection'
import { ActionMenu } from '../../design/ActionMenu'
import { TicketWatchers } from './TicketWatchers'
import { useFieldLayout } from './fieldLayout'
import { OpenChildrenNote, ParentArchivedNote } from './ParentNotices'
import { ReferencedBy } from '../docs/ReferencedBy'
import { messageHref } from '../conversations/messageHref'
import { HistoryTab } from './HistoryTab'
import { withTexts } from '../../i18n/withTexts'
import { useHistoryAddress } from '../history/historyAddress'
import { ScheduleSection } from './PlanFields'
import { SavedButtons } from '../personal/SavedButtons'
import { useIsMobile } from '../../design/useIsMobile'
import { WatchButton } from '../attention/WatchButton'
import { TicketPlanning, TicketProperties } from './TicketProperties'
import { useProjectContext } from './useProjectContext'
import type { ProjectContext } from './projectContext'
import { formatDue, isPriority, markdownFits } from './ticketModel'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { useShortConflict } from '../markdown-editor/conflict'
import { noteUnsent, settleUnsent, useUnsent } from '../../app/unsent'
import { keptEditBase } from '../../app/keptEdit'
import { KeptEditOffer } from '../markdown-editor/KeptEditOffer'
import { useTicketTitle } from './useTicketTitle'
import { useKeptField } from '../markdown-editor/useKeptField'
import { TicketEnded, TicketUnsent } from './TicketUnsent'
import { useSession } from '../identity/useSession'
import { TicketMarkdownEditor, TicketMarkdownView, useTicketMarkdownUploads } from './TicketMarkdown'
import { FileDropZone } from '../files/FileDropZone'
import { TicketAttachments, type TicketAttachmentHandle } from './TicketAttachments'
import { useTicketEditor, type TicketConflict } from './useTicketEditor'
import { TicketTitle } from './TicketTitle'
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon } from '../../design/icons'
import { useTicketAutomationActions } from '../automation/ManualRun'
import { TicketActionsMenu } from './TicketActionsMenu'
import { useTransitionFlow } from './transition'
import { useClipboardCopy } from '../../ui/clipboard'
import { UnsavedBlocker, type UnsavedCopy } from '../../ui/UnsavedBlocker'
import { TICKET_PANEL, leavesTicketPanel } from './panelParam'
import { StateMenu } from './StateMenu'

/** Below this panel width Favorite, Later and Pin fold into one More menu; Watch and Previous / Next stay. */
const NARROW_PANEL_REM = 37.5
const CommentList = lazy(() => import('./CommentsTab').then((module) => ({ default: module.CommentList })))
const CommentComposer = lazy(() => import('./CommentsTab').then((module) => ({ default: module.CommentComposer })))
// The history window brings the comparison with it.
const TicketHistory = lazy(() => withTexts(() => import('./TicketHistory'), 'TicketHistory')().then((module) => ({ default: module.TicketHistory })))

/**
 * True while the element is narrower than `limit`, a DOM without ResizeObserver counts as wide. `null` only until the
 * first layout effect has measured it, which is before anything is painted: what depends on the width is not shown (so
 * none of its queries starts) until the width is known. Starting wide and folding a moment later, when the observer first
 * reported, mounted Watch, Later and Pin twice, once in each arrangement, and the first requests were cancelled by the
 * swap (PFI-144).
 */
function useNarrowWidth(ref: React.RefObject<HTMLElement | null>, rems: number): boolean | null {
  const [narrow, setNarrow] = useState<boolean | null>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') {
      setNarrow(false)
      return
    }
    // In rem, so a larger text stacks sooner (PFI-353); read each time, the setting can change.
    const limit = () => rems * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16)
    // The observer reports the content box; this is the same width, read now.
    const style = getComputedStyle(element)
    setNarrow(element.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0) < limit())
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < limit()))
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref, rems])
  return narrow
}

type TabId = 'comments' | 'activity' | 'history'

/**
 * Ticket detail beside the Board. The Board stays visible and the panel is addressed by the URL,
 * so the back button, a shared link and a refresh all return to the same Ticket.
 */
/** The question a changed description asks before it is left, by Esc or by a navigation. */
const DESCRIPTION_LEAVE: UnsavedCopy = {
  title: 'work.description.leave.title',
  body: 'work.description.leave.body',
  keep: 'work.description.leave.keep',
  leave: 'work.description.leave.discard',
  saveAndLeave: 'work.description.leave.discard',
}

export function TicketPanel({ ticketId, onClose, onOpenTicket, pane }: { ticketId: string; onClose: () => void; onOpenTicket: (id: string) => void; pane?: PaneControls }) {
  const { t } = useI18n()
  const ticketQuery = useQuery(queries.ticket(ticketId))
  const projectId = ticketQuery.data?.projectId ?? ''
  // Opening the panel on a Ticket I can read is a visit (PFI-149); a failed read is not.
  useRecordVisit(ticketQuery.data?.workspaceId ?? '', 'TICKET', ticketId, ticketQuery.isSuccess)
  const { board, context: projectContext } = useProjectContext(projectId)
  const enabled = projectId.length > 0

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // Escape in a dialog opened from the panel (the description's reference picker) closes that dialog only.
    if (event.target instanceof Element && event.target.closest('dialog[open]')) return
    if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229) onClose()
  }

  // Refused now, or refused and being asked again (the refusal empties the query, not the time it was last read): the
  // access-ended view stays instead of giving way to "loading" at every read.
  const refused = (ticketQuery.isError && isAccessRefusal(ticketQuery.error)) || (ticketQuery.data === undefined && ticketQuery.dataUpdatedAt > 0)

  let content
  let showBody = false
  if (!refused && (ticketQuery.isPending || (enabled && board.isPending))) {
    content = <p className="hint" role="status">{t('work.panel.loading')}</p>
  } else if (refused || (ticketQuery.isError && !ticketQuery.data)) {
    content = refused
      // M53: what the person typed in this Ticket stays readable and copyable; nothing else of it is shown.
      ? <TicketEnded ticketId={ticketId}>
          <Button variant="secondary" onClick={onClose}>{t('work.panel.notFound.back')}</Button>
        </TicketEnded>
      : (
        <p className="hint" role="alert">
          {t('work.panel.error')} <Button variant="secondary" onClick={() => void ticketQuery.refetch()}>{t('work.panel.retry')}</Button>
        </p>
      )
  } else if (board.isError && !projectContext) {
    content = (
      <p className="hint" role="alert">
        {t('work.panel.error')} <Button variant="secondary" onClick={() => void board.refetch()}>{t('work.panel.retry')}</Button>
      </p>
    )
  } else if (!projectContext || !ticketQuery.data) {
    content = <p className="hint" role="status">{t('work.panel.loading')}</p>
  } else {
    const ctx = projectContext
    showBody = true
    // A read that fails for a while leaves the Ticket, and what is being typed in it, where they are.
    const failed = ticketQuery.isError ? ticketQuery : board.isError ? board : null
    content = (
      <>
        {failed ? (
          <p className="hint" role="alert">
            {t('work.panel.error')} <Button variant="secondary" onClick={() => void failed.refetch()}>{t('work.panel.retry')}</Button>
          </p>
        ) : null}
        <TicketBody key={ticketQuery.data.id} ticket={ticketQuery.data} ctx={ctx} onClose={onClose} onOpenTicket={onOpenTicket} />
      </>
    )
  }

  return (
    <aside className="detail-panel ticket-panel" aria-label={t('work.panel.label')} onKeyDown={onKeyDown}>
      {pane ? <ResizeHandle pane={pane} label={t('work.panel.resize')} resetLabel={t('layout.resetWidth')} /> : null}
      {showBody ? content : (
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

/**
 * The one way from the panel to the Ticket's place in its Project (PFI-107): a Ticket opened over a conversation never moves
 * the person there by itself. Not shown where the page already is that Project's work.
 */
function OpenInProject({ ticket, workspaceId, block }: { ticket: Ticket; workspaceId: string; block?: boolean }) {
  const { t } = useI18n()
  const { pathname } = useLocation()
  const to = `/w/${workspaceId}/projects/${ticket.projectId}/work?panel=${TICKET_PANEL}:${ticket.id}`
  if (pathname.startsWith(`/w/${workspaceId}/projects/${ticket.projectId}`) && !pathname.includes('/chat/')) return null
  return (
    <Link className={block ? 'btn btn-secondary open-in-project open-in-project-block' : 'btn btn-ghost open-in-project'} to={to}>{t('work.panel.openInProject')} <span aria-hidden="true">↗</span></Link>
  )
}

/** The panel's top bar: key (click to copy), State, sibling navigation, watch and saved buttons. */
function TicketHead({ ticket, ctx, workspaceId, busy, stateName, titleHidden, toTop, onStatus, onClose, onOpenTicket, headingRef }: {
  /** The heading that takes the focus when the ticket opens. */
  headingRef: RefObject<HTMLHeadingElement | null>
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
  const [copyOpen, setCopyOpen] = useState(false)
  const [moveOpen, setMoveOpen] = useState(false)
  const [mirrorOpen, setMirrorOpen] = useState(false)
  // Copy, Move and Mirror make or change Tickets in a Project: an editor's actions.
  const automation = useTicketAutomationActions(workspaceId, ticket.projectId, ticket.id, ctx.board.canEdit)
  const transferActions = ctx.board.canEdit ? [{ key: 'copy', label: t('work.copy.button'), onSelect: () => setCopyOpen(true) }, { key: 'move', label: t('work.move.button'), onSelect: () => setMoveOpen(true) }, { key: 'mirror', label: t('work.mirror.button'), onSelect: () => setMirrorOpen(true) }, ...automation.actions] : []
  const clipboard = useClipboardCopy()
  const headRef = useRef<HTMLElement>(null)
  const narrow = useNarrowWidth(headRef, NARROW_PANEL_REM)

  async function copyKey() {
    if (!(await clipboard.copy(ticket.key))) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <>
      <header ref={headRef} className="ticket-panel-head">
        {/* The panel's heading, named by the ticket: it takes the focus when a ticket opens, so a screen reader says which
            one and Tab goes on from the top of the panel (KB-PANEL). The key and title are shown below it already; while
            it has the keyboard's focus the row is outlined. */}
        <h2 ref={headingRef} className="visually-hidden ticket-panel-heading" tabIndex={-1}>{ticket.key} {ticket.title}</h2>
        <div className="head-cluster">
          <button type="button" className="btn btn-ghost panel-back" onClick={onClose}>← {t('work.panel.back')}</button>
          <div className="ticket-id">
            <span className={`kind-chip kind-${ticket.hierarchyKind.toLowerCase()}`}>{t(`work.kind.${ticket.hierarchyKind}`)}</span>
            <button type="button" className="key-button" onClick={() => void copyKey()} title={t('work.panel.keyCopy')}>
              {copied ? t('work.panel.keyCopied') : ticket.key}
            </button>
            {/* One State control everywhere: the List's and Table's menu, a sheet on a phone. A State is saved only when the person
                chooses it, never while browsing with the arrow keys as a native select did (X2-08). */}
            <StateMenu
              ticket={{ id: ticket.id, key: ticket.key, projectId: ticket.projectId, statusId: ticket.statusId, hierarchyKind: ticket.hierarchyKind, ticketType: ticket.ticketType, stateName, stateCategory: ctx.board.states.find((state) => state.id === ticket.statusId)?.category ?? 'NOT_STARTED' }}
              known={ctx.board.states}
              disabled={!canEdit}
              name={`${t('work.panel.status')}: ${stateName}`}
              // The control stays while a save runs, so the focus stays on it; a second choice then waits for none.
              onPick={(id) => { if (!busy) onStatus(id) }}
            />
          </div>
          {titleHidden ? (
            <button type="button" className="compact-title" title={ticket.title} onClick={toTop}>
              <span className="compact-title-text">{ticket.title}</span>
            </button>
          ) : null}
        </div>
        <div className="ticket-head-tools">
          {mobile ? null : <OpenInProject ticket={ticket} workspaceId={workspaceId} />}
          {mobile ? null : <SiblingNav ticket={ticket} ctx={ctx} onOpen={onOpenTicket} />}
          {narrow === null ? null : narrow && !mobile ? (
            <>
              <span className="ticket-saved"><WatchButton kind="TICKET" targetId={ticket.id} /></span>
              <TicketActionsMenu workspaceId={workspaceId} ticketId={ticket.id} projectId={ticket.projectId} actions={transferActions} />
            </>
          ) : (
            <span className="ticket-saved">
              <WatchButton kind="TICKET" targetId={ticket.id} />
              <SavedButtons workspaceId={workspaceId} ticketId={ticket.id} projectId={ticket.projectId} />
              <ActionMenu label={t('work.panel.more')} items={transferActions.map((action) => ({ key: action.key, label: action.label, onSelect: action.onSelect }))} />
            </span>
          )}
          <button type="button" className="icon-button panel-close" aria-label={t('work.panel.close')} onClick={onClose}><CloseIcon /></button>
        </div>
      </header>
      {clipboard.fallback}
      {automation.dialog}
      {moveOpen ? <MoveTicketDialog ticket={ticket} workspaceId={workspaceId} onClose={() => setMoveOpen(false)} /> : null}
      {mirrorOpen ? <MirrorTicketDialog ticket={ticket} workspaceId={workspaceId} sourceStatusName={stateName} onClose={() => setMirrorOpen(false)} /> : null}
      {copyOpen ? <CopyTicketDialog ticket={ticket} workspaceId={workspaceId} onClose={() => setCopyOpen(false)} /> : null}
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
    case 'transitionNotAllowed': return 'work.move.transitionNotAllowed'
    case 'transitionForbidden': return 'work.move.transitionForbidden'
    case 'transitionInvalid': return 'work.move.transitionInvalid'
    case 'transitionValidation': return 'work.move.transitionValidation'
    case 'move': return 'work.move.error'
    case 'invalidValue': return 'work.panel.invalidValue'
    case 'accessEnded': return 'work.panel.accessEnded'
    case 'notEditable': return 'work.panel.notEditable'
    case 'lost': return 'lost.save'
    case 'save':
    default: return 'work.panel.saveError'
  }
}

function TicketBody({ ticket, ctx, onClose, onOpenTicket }: { ticket: Ticket; ctx: ProjectContext; onClose: () => void; onOpenTicket: (id: string) => void }) {
  const { t, locale } = useI18n()
  const mobile = useIsMobile()
  const { workspaceId = '' } = useParams()
  // An archived Ticket is read-only for everyone.
  const canEdit = ctx.board.canEdit && !ticket.archivedAt
  const transitionFlow = useTransitionFlow()
  const editor = useTicketEditor(ticket, transitionFlow.run, (stateId) => ctx.board.states.find((state) => state.id === stateId)?.name ?? '')
  const layout = useFieldLayout(ticket.workspaceId)
  const [tab, setTab] = useState<TabId>('comments')
  const history = useHistoryAddress()
  // A link to a comment (`?comment=`) is read on the comments tab, whichever tab was open.
  const linkedComment = new URLSearchParams(useLocation().search).get('comment')
  useEffect(() => { if (linkedComment) setTab('comments') }, [linkedComment])
  const [descriptionResets, setDescriptionResets] = useState(0)
  const [propsOpen, setPropsOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const title = useTicketTitle(ticket, rootRef, editor.failure)
  // Opening a ticket, or another one in the same panel, puts the focus on its heading: not in the comment box at the end,
  // and not on the Board behind (KB-PANEL). A mouse user's typing then lands in no field either.
  const headingRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true })
  }, [ticket.id])
  const [commentView, setCommentView] = useState<{ total: number; shown: number } | null>(null)
  const onCommentView = useCallback((view: { total: number; shown: number }) => setCommentView(view), [])
  const sectionIds = ['ticket-description', 'ticket-attachments', 'ticket-children', 'ticket-deps', 'ticket-comments']
  const attachmentsRef = useRef<TicketAttachmentHandle>(null)
  const scroll = useTicketScroll(rootRef, ticket.id, sectionIds)
  const chipRow = useChipInView(scroll.active)
  const commentCount = useQuery(queries.ticketComments(ticket.id)).data?.length
  const attachments = useQuery(queries.ticketAttachments(ticket.id)).data
  const attachmentCount = attachments?.length
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  // Everything in an archived Project is read-only, comments included: the note says why, and no comment box invites a write that is refused.
  const projectArchived = isArchived(space.data?.projects.find((project) => project.id === ticket.projectId))
  const parentTicket = useQuery({
    ...queries.ticket(ticket.parentId ?? ''),
    enabled: ticket.parentId !== null,
  })

  const descriptionKept = useKeptField(keptEditBase(useSession().data?.id, 'ticket-description', ticket.id))
  const channel = ticket.channelId ? space.data?.channels.find((item) => item.id === ticket.channelId) : undefined
  const project = space.data?.projects.find((item) => item.id === ticket.projectId)

  const stateName = ctx.board.states.find((state) => state.id === ticket.statusId)?.name ?? ''
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView?.({ block: 'start' })
  const failureText = editor.failure ? t(failureMessageKey(editor.failure)) : ''
  // A failed title save is shown at the title with its own retry and cancel; the panel's general line would repeat it.
  const titleFailure = title.saveFailed && (editor.failure === 'save' || editor.failure === 'lost')

  return (
    <>
      {transitionFlow.dialog}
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
        headingRef={headingRef}
      />
      <nav {...chipRow} className="section-chips" aria-label={t('work.panel.sections')}>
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
      {ticket.archivedAt ? <p className="board-note" role="note">{t('archive.banner')}</p> : projectArchived ? <p className="board-note" role="note">{t('life.banner.project')}</p> : !canEdit ? <p className="board-note" role="note">{t('work.panel.readOnly')}</p> : null}
      {!canEdit ? <TicketUnsent ticketId={ticket.id} commentBox={!ticket.archivedAt && !projectArchived} /> : null}
      <ParentArchivedNote ticket={ticket} parent={parentTicket.data} canManage={ctx.board.canManageWorkflow} onOpenTicket={onOpenTicket} />
      {ticket.hierarchyKind !== 'SUBTASK' && ctx.board.states.find((state) => state.id === ticket.statusId)?.category === 'DONE' ? <OpenChildrenNote summary={ticket.childSummary} /> : null}
      {editor.conflict ? (
        <ConflictBanner conflict={editor.conflict} ticket={ticket} ctx={ctx} busy={editor.busy} onReapply={() => {
          // The banner re-applies no description (its Editor does), and the panel may be closed before the answer.
          const sent = editor.conflict?.patch.title
          void editor.reapply().then((ok) => {
            if (ok && sent !== undefined) title.applied(sent)
          })
        }} onDiscard={() => {
          // Discarding my change discards what was kept of it; an offer for something else stays.
          if (editor.conflict?.patch.title !== undefined || title.draft !== ticket.title) title.edit(ticket.title)
          if (editor.conflict?.patch.descriptionMd !== undefined) descriptionKept.discard()
          setDescriptionResets((count) => count + 1)
          editor.discard()
        }} />
      ) : null}
      {failureText && !titleFailure ? <p className="board-error" role="alert">{failureText}</p> : null}

      <TicketTitle
        title={ticket.title}
        canEdit={canEdit}
        draft={title.draft}
        onDraft={title.edit}
        onSave={(sent) => editor.save({ title: sent }, title.sendRevision()).then((ok) => {
          if (ok) {
            settleUnsent(`ticket:${ticket.id}`, 'title', sent)
            title.kept.settle(sent)
          }
          title.setSaveFailed(!ok)
          return ok
        })}
        offered={title.held}
        inConflict={editor.conflict?.patch.title !== undefined}
        onChooseOffer={() => title.kept.edit(() => undefined)}
        failed={titleFailure}
        lost={editor.failure === 'lost'}
        onDismissFailure={editor.clearFailure}
      />
      {title.draft === ticket.title ? <KeptEditOffer part="title" readOnly={!canEdit} base={title.kept.base} saved={ticket.title} onStanding={title.setOffered} onContinue={title.resume} /> : null}
      {title.changedElsewhere ? (
        <p className="hint" role="status">
          {t('work.field.changedElsewhere', { value: ticket.title })}{' '}
          <Button type="button" variant="ghost" onClick={() => title.edit(ticket.title)}>{t('work.field.useTheirs')}</Button>
        </p>
      ) : null}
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
          <TicketProperties
            ticket={ticket}
            ctx={ctx}
            canEdit={canEdit}
            frozen={projectArchived}
            busy={editor.busy}
            onSave={(patch, revisionNo) => void editor.save(patch, revisionNo)}
            onStatus={(statusId) => void editor.changeStatus(statusId)}
            extra={(
              <div className="side-extra">
                {layout.shown('watchers') ? <TicketWatchers ticketId={ticket.id} members={ctx.members} /> : null}
                <TicketPlanning ticket={ticket} ctx={ctx} canEdit={canEdit} busy={editor.busy} onPlan={(action) => void editor.perform(action)} />
                {layout.shown('schedule') ? <ScheduleSection ticket={ticket} workspaceId={workspaceId} canManageProject={ctx.board.canManageWorkflow} canEdit={canEdit} busy={editor.busy} save={editor.save} /> : null}
              </div>
            )}
          />
        </div>
        <div className="ticket-main">
          <FileDropZone className="ticket-file-surface" disabled={!canEdit} onFiles={(files) => attachmentsRef.current?.addFiles(files)}>
            <div id="ticket-description">
              <DescriptionSection key={`description-${String(descriptionResets)}`} ticket={ticket} attachments={attachments} canEdit={canEdit} busy={editor.busy} save={editor.save} conflict={editor.conflict} clearConflict={editor.discard} />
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
          <MirrorSection ticketId={ticket.id} workspaceId={workspaceId} sourceStatusName={stateName} />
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
              {tab === 'comments' ? <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}><CommentList ticketId={ticket.id} workspaceId={ticket.workspaceId} onView={onCommentView} projectArchived={projectArchived} /></Suspense> : null}
              {tab === 'activity' ? <ActivityTab ticketId={ticket.id} /> : null}
              {tab === 'history' ? <HistoryTab ticket={ticket} /> : null}
            </div>
          </section>
          <footer className="ticket-meta-foot">
            {project ? <Link to={`/w/${workspaceId}/projects/${project.id}/work`}>{project.name}</Link> : null}
            <span>{channel ? `#${channel.name}` : t('work.channel.project')}</span>
            {layout.shown('createdAt') ? <span>{t('work.field.created')} {formatStamp(ticket.createdAt, locale)}</span> : null}
            {ticket.copiedFrom ? <span>{t('work.copiedFrom', { key: ticket.copiedFrom.key })}</span> : null}
            <span className="ticket-meta-actions">
            {ctx.board.canManageWorkflow ? <ArchiveTicketButton ticketId={ticket.id} ticketKey={ticket.key} projectId={ticket.projectId} archived={Boolean(ticket.archivedAt)} /> : null}
            {ctx.board.canManageWorkflow ? <TrashTicketButton ticketId={ticket.id} ticketKey={ticket.key} projectId={ticket.projectId} onDone={onClose} /> : null}
            </span>
          </footer>
        </div>
      </div>
      </div>
    </div>
      {/* At the level of the Ticket, so that choosing another tab under it does not take the window away. */}
      {history.record === null ? null : (
        <Suspense fallback={null}><TicketHistory key={ticket.id} ticket={ticket} canEdit={canEdit && !projectArchived} address={history} /></Suspense>
      )}
      {/* On a phone the way to the Project is the last thing of the detail (design 11), not a crowded top bar. */}
      {mobile ? <div className="open-in-project-row"><OpenInProject ticket={ticket} workspaceId={ticket.workspaceId} block /></div> : null}
      {scroll.scrolled || (tab === 'comments' && commentView && commentView.shown < commentView.total) ? (
        <div className="scroll-hint">
          {tab === 'comments' && commentView && commentView.shown < commentView.total ? <span>{t('work.comments.viewing', { total: commentView.total, shown: commentView.shown })}</span> : <span />}
          {scroll.scrolled ? <button type="button" className="to-top" onClick={scroll.toTop}>↑ {t('work.panel.toTop')}</button> : null}
        </div>
      ) : null}
      {tab === 'comments' && !ticket.archivedAt && !projectArchived ? <Suspense fallback={null}><CommentComposer ticketId={ticket.id} workspaceId={ticket.workspaceId} projectId={ticket.projectId} /></Suspense> : null}
    </>
  )
}

/** A click on a link or reference inside the description, or one that ends a text selection, is not a request to expand. */
function clickTogglesDescription(target: EventTarget): boolean {
  if (target instanceof Element && target.closest('a, button, [role="link"]')) return false
  return window.getSelection()?.isCollapsed ?? true
}

export function DescriptionSection({
  ticket,
  attachments,
  canEdit,
  busy,
  save,
  conflict,
  clearConflict,
}: {
  ticket: Ticket
  attachments?: TicketAttachment[]
  canEdit: boolean
  busy: boolean
  save: (patch: { descriptionMd: string }, revisionNo?: number) => Promise<boolean>
  conflict: TicketConflict | null
  clearConflict: () => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const saved = ticket.descriptionMd ?? ''
  const [draft, setDraft] = useState<string | null>(null)
  useUnsent(`ticket:${ticket.id}`, 'description', draft !== null && draft !== saved ? draft : null)
  const [base, setBase] = useState({ revisionNo: ticket.revisionNo, markdown: saved })
  // C-5: the unsaved description edit, kept per tab with the revision it started from (it ends with the edit, saved or cancelled).
  const kept = useKeptField(keptEditBase(useSession().data?.id, 'ticket-description', ticket.id))
  useEffect(() => {
    if (draft !== null) kept.keep({ text: draft, initial: base.markdown, version: base.revisionNo })
  }, [draft, base, kept])
  /** The edit ends (saved, cancelled or dropped): nothing is kept. Said where it ends, not from an effect: the section can be drawn again by the save. */
  function endEdit() {
    kept.discard()
    setDraft(null)
  }
  const [expanded, setExpanded] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const saving = useRef(false)
  const files = useTicketMarkdownUploads(ticket.workspaceId, async (id) => {
    await api.attachTicketFile(ticket.id, id)
    void queryClient.invalidateQueries({ queryKey: queryKeys.ticketAttachments(ticket.id) })
  })
  const editing = draft !== null
  // A description is merged, never sent whole over the latest: the Editor offers the same merge as a Doc, hidden references
  // carried (M63). The banner leaves the description to it.
  const shortConflict = useShortConflict()
  const descriptionInConflict = conflict?.patch.descriptionMd !== undefined && draft !== null
  const canSave = canEdit && !conflict && !busy && !files.blocking && draft !== null && markdownFits(draft) && !shortConflict.marked(draft)

  function reload(markdown: string) {
    clearConflict()
    setBase({ revisionNo: ticket.revisionNo, markdown: saved })
    setDraft(markdown)
  }

  async function commit() {
    if (!canSave || saving.current || draft === null) return
    if (draft === base.markdown) {
      endEdit()
      return
    }
    saving.current = true
    try {
      if (await save({ descriptionMd: draft }, base.revisionNo)) {
        kept.settle(draft)
        settleUnsent(`ticket:${ticket.id}`, 'description', draft)
        setDraft(null)
      }
    } finally {
      saving.current = false
    }
  }

  const long = saved.split('\n').length > 8 || saved.length > 600
  function cancelByKey() {
    if (conflict || busy || draft === null) return
    if (draft === base.markdown && !files.blocking) { files.discard(); endEdit() }
    else setLeaving(true)
  }

  return (
    <section className="ticket-section description">
      {/* Edit and More sit on the heading's line, so the text starts right below it (fix2). */}
      <div className="ticket-section-head">
        <h3>{t('work.field.description')}</h3>
        {!editing && canEdit ? <Button type="button" variant="secondary" disabled={busy} onClick={() => { const open = () => { setBase({ revisionNo: ticket.revisionNo, markdown: saved }); setDraft(saved) }; kept.edit(open) }}>{t('work.description.edit')}</Button> : null}
        {!editing && long ? <button type="button" className="more-button" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>{expanded ? t('work.less') : t('work.more')}</button> : null}
      </div>
      {!editing ? <KeptEditOffer part="description" readOnly={!canEdit} base={kept.base} onContinue={(found) => { setBase({ revisionNo: found.version, markdown: found.initial }); setDraft(found.text) }} /> : null}
      {editing ? (
        <div
          className="description-edit"
          onKeyDown={(event) => {
            // Escape on the Preview tab, the toolbar or Save/Cancel leaves the edit as in the text box (PFI-049):
            // it never reaches the panel, which would close the Ticket and drop the draft.
            if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.target instanceof Element && event.target.closest('dialog[open]')) return
            event.preventDefault()
            cancelByKey()
          }}
        >
          <TicketMarkdownEditor
            value={draft}
            workspaceId={ticket.workspaceId}
            context="ticket-description"
            toolbar="full"
            label={t('work.field.description')}
            autoFocus
            disabled={!canEdit || busy}
            onChange={setDraft}
            onCancel={cancelByKey}
            onSubmit={() => void commit()}
            attachments={attachments}
            files={files.provider}
            onUploadsChange={files.onUploadsChange}
            conflict={descriptionInConflict ? {
              onReapply: () => {
                const merged = shortConflict.reapply(base.markdown, draft ?? '', saved)
                reload(merged.text)
                return merged
              },
              onDiscard: () => reload(saved),
            } : null}
          />
          {files.failed ? <p className="board-error" role="alert">{t('composer.failedBlocksSave')}</p> : null}
          <div className="dialog-actions">
            <Button type="button" variant="secondary" disabled={busy || conflict !== null} onClick={() => { files.discard(); endEdit() }}>{t('work.description.cancel')}</Button>
            <Button type="button" disabled={!canSave} onClick={() => void commit()}>{t('work.description.save')}</Button>
          </div>
          {/* Back, Forward or an in-app navigation that closes the panel asks the same question as Esc (PFI-049). */}
          <UnsavedBlocker active={draft !== base.markdown || files.blocking} copy={DESCRIPTION_LEAVE} leaves={leavesTicketPanel} leaveTone="danger" onLeave={() => { files.discard(); kept.discard(); noteUnsent(`ticket:${ticket.id}`, 'description', null) }} />
          <Dialog open={leaving} title={t('work.description.leave.title')} onClose={() => setLeaving(false)} closeWithBack={false}>
            <p className="confirm-body">{t('work.description.leave.body')}</p>
            <div className="dialog-actions">
              <Button type="button" variant="secondary" data-autofocus onClick={() => setLeaving(false)}>{t('work.description.leave.keep')}</Button>
              <Button type="button" variant="danger" onClick={() => { setLeaving(false); files.discard(); endEdit() }}>{t('work.description.leave.discard')}</Button>
            </div>
          </Dialog>
        </div>
      ) : (
        <>
          {/* The text holds links and checkboxes, so it is not a button itself (axe: nested-interactive): a real button expands and
              folds it, and a click on the text itself still does. */}
          <div
            className={`ticket-description-read${long && !expanded ? ' clamped' : ''}${saved ? '' : ' empty'}`}
            onClick={(event) => { if (long && clickTogglesDescription(event.target)) setExpanded((open) => !open) }}
          >
            {saved ? <TicketMarkdownView source={saved} attachments={attachments} /> : <p className="description-view empty">{t('work.value.empty')}</p>}
          </div>
          {long ? (
            <button type="button" className="link-button description-toggle" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
              {t(expanded ? 'work.less' : 'work.more')}
            </button>
          ) : null}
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
