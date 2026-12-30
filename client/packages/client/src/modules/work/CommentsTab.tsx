import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useInRouterContext } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { TicketComment } from '@penfii/contracts'
import { isApiError, isVersionConflict, newIdempotencyKey } from '@penfii/api-client'
import { isArchived, readOnlyRefusal } from '../spaces/lifecycle'
import { api } from '../../api'
import { Button, useConfirm } from '../../design/ui'
import { AuthorCard } from '../people/AuthorCard'
import { formatDate, formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { hasFreshQueryResult } from '../../data/queryRead'
import { useSession } from '../identity'
import { isOfflineRefusal, useClearWhenOnline } from '../../app/offlineWrites'
import { dropKeptEdit, focusKeptEdit, hasKeptEdit, keepEdit, keptEditBase, settleKeptEdit } from '../../app/keptEdit'
import { KeptEditOffer } from '../markdown-editor/KeptEditOffer'
import { commentDraftBase, useKeptDraft } from '../../app/useKeptDraft'
import { settleUnsent, useUnsent } from '../../app/unsent'
import { AttachButton } from '../files/AttachButton'
import { AttachmentList, UploadCards } from '../files/AttachmentList'
import { FileDropZone } from '../files/FileDropZone'
import { useFileUploads } from '../files/useFileUploads'
import { focusEditButton } from '../comments/focusEditButton'
import { useKeepRowFocus } from './useKeepRowFocus'
import { fileMarkdown } from '../markdown-editor/references'
import { useShortConflict } from '../markdown-editor/conflict'
import type { MarkdownEditorHandle } from '../markdown-editor/types'
import { markdownFits } from './ticketModel'
import { focusIsLost } from '../../design/focusMain'
import { TicketMarkdownEditor, TicketMarkdownView, useTicketMarkdownUploads } from './TicketMarkdown'
import { UnsavedBlocker, type UnsavedCopy } from '../../ui/UnsavedBlocker'
import { leavesTicketPanel } from './panelParam'
import { markWorded } from '../../ui/errorText'
import { LinkedComment } from '../comments/LinkedComment'
import { PersonAvatar } from '../people/faces'
import { QueryError } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

type EditResult = 'saved' | 'failed' | TicketComment

const INITIAL_VISIBLE = 5
const SEEN_PREFIX = 'penfii.ticketSeen.'

function readSeen(ticketId: string): string | null {
  try {
    return window.localStorage.getItem(SEEN_PREFIX + ticketId)
  } catch {
    return null
  }
}

function writeSeen(ticketId: string, stamp: string) {
  try {
    window.localStorage.setItem(SEEN_PREFIX + ticketId, stamp)
  } catch {
    // Without storage the marker simply does not persist.
  }
}

/**
 * Comments are a flat list apart from the system's change records. Anyone who can read may comment.
 * The list shows the newest first-seen comments and folds older ones behind "earlier comments"; a divider
 * marks where comments the viewer has not seen begin (the last-seen stamp lives in this browser only).
 */
export function CommentList({ ticketId, workspaceId, onView, projectArchived = false }: {
  ticketId: string
  workspaceId: string
  onView?: (view: { total: number; shown: number }) => void
  /** The server's `canEdit` of a comment does not say this: nothing is saved in an archived Project. */
  projectArchived?: boolean
}) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const comments = useQuery(queries.ticketComments(ticketId))
  const session = useSession()
  const meId = session.data?.id
  const [editing, setEditing] = useState<TicketComment | null>(null)
  // C-5: an unsaved edit kept by this tab is continued with its text; the comment then stands as it was when the edit started.
  const [resumed, setResumed] = useState<string | null>(null)
  const keptBase = (commentId: string) => keptEditBase(meId, 'ticket-comment', commentId)
  const listRef = useRef<HTMLDivElement>(null)
  const [actionFailed, setActionFailed] = useState<false | 'error' | 'archived' | 'lost.save' | 'lost.done'>(false)
  // The line about an archived Project goes with the archiving.
  useEffect(() => { if (!projectArchived) setActionFailed((now) => (now === 'archived' ? false : now)) }, [projectArchived])
  // Edit and Delete are taken away when the Project is archived; the keyboard stays on their comment.
  useKeepRowFocus('[data-comment-id]')
  const [showAll, setShowAll] = useState(false)
  const unfold = useCallback(() => setShowAll(true), [])
  const inRouter = useInRouterContext()
  const { confirm, dialog: confirmDialog } = useConfirm()
  // What was seen before this visit; fixed for the visit so the divider does not vanish while reading.
  const seenAt = useRef<string | null | undefined>(undefined)

  const all = useMemo(() => comments.data ?? [], [comments.data])
  if (seenAt.current === undefined && comments.isSuccess) seenAt.current = readSeen(ticketId)
  const since = seenAt.current ?? null
  const isNew = (comment: { createdAt: string; authorId: string }) => since !== null && comment.createdAt > since && comment.authorId !== meId
  const newCount = all.filter(isNew).length
  const visibleCount = showAll ? all.length : Math.min(all.length, Math.max(INITIAL_VISIBLE, newCount))
  // A folded comment with an unsaved edit is listed too: the sign-out counts that edit, so it has to be reachable. So is the
  // one being edited, whose kept text goes when it is typed back to its start or saved while its box is still open.
  const shown = all.filter((comment, at) => at >= all.length - visibleCount || comment.id === editing?.id || hasKeptEdit(keptBase(comment.id)))
  /** A linked comment among the folded older ones is unfolded before it is shown. */
  const showLinked = useCallback((at: number) => {
    if (at >= all.length - visibleCount) return true
    unfold()
    return false
  }, [all.length, visibleCount, unfold])
  const firstNewId = shown.find(isNew)?.id

  useEffect(() => {
    onView?.({ total: all.length, shown: shown.length })
  }, [all.length, shown.length, onView])

  useEffect(() => {
    const latest = all.reduce<string | null>((max, comment) => (max === null || comment.createdAt > max ? comment.createdAt : max), null)
    if (latest) writeSeen(ticketId, latest)
  }, [all, ticketId])

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.ticketComments(ticketId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.ticketActivity(ticketId) }),
    ])
  }

  /** A write the Project's archiving refused: said so, and the Project list is read again so that the actions follow. */
  function refused(cause: unknown, lost: 'lost.save' | 'lost.done') {
    const archived = readOnlyRefusal(cause) === 'project'
    setActionFailed(archived ? 'archived' : noAnswer(cause) ? lost : 'error')
    if (archived) void queryClient.invalidateQueries({ queryKey: queries.space(workspaceId).queryKey })
  }

  /** Back from the editor: the keyboard returns to the comment's Edit link, where it was. */
  function finishEditing(commentId: string) {
    dropKeptEdit(keptBase(commentId))
    setResumed(null)
    setEditing(null)
    focusEditButton(listRef.current, commentId)
  }

  /** `saved`, the newer comment on a version conflict, or `failed` (the box stays, with what was typed and added). */
  async function saveEdit(commentId: string, bodyMd: string, expectedVersion: number, fileIds: string[]): Promise<EditResult> {
    setActionFailed(false)
    try {
      await api.editTicketComment(ticketId, commentId, bodyMd, expectedVersion, fileIds)
      settleKeptEdit(keptBase(commentId))
      // The edit closes itself once its files are the comment's (TicketCommentEdit), so closing never removes them.
      void refresh()
      return 'saved'
    } catch (cause) {
      if (isVersionConflict(cause)) {
        const previousUpdatedAt = comments.dataUpdatedAt
        const refreshed = await comments.refetch({ cancelRefetch: false })
        if (!hasFreshQueryResult(refreshed, previousUpdatedAt) || !refreshed.isSuccess) {
          setActionFailed('error')
          return 'failed'
        }
        const latest = refreshed.data.find((comment) => comment.id === commentId)
        if (latest && latest.version !== expectedVersion) return latest
      }
      // The box stays, with what was typed in it.
      refused(cause, 'lost.save')
      return 'failed'
    }
  }

  async function removeComment(commentId: string) {
    const ok = await confirm({ title: t('work.comments.deleteTitle'), body: t('work.comments.deleteConfirm'), confirmLabel: t('work.comments.delete') })
    if (!ok) return
    setActionFailed(false)
    try {
      await api.deleteTicketComment(ticketId, commentId)
      await refresh()
    } catch (cause) {
      refused(cause, 'lost.done')
    }
  }

  return (
    <div className="comments" ref={listRef}>
      {inRouter ? <LinkedComment list={listRef} ids={all.map((comment) => comment.id)} query={comments} scope={ticketId} prepare={showLinked} message={t('work.comments.gone')} /> : null}
      {comments.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {comments.isError ? <QueryError query={comments} message={t('work.comments.loadError')} compact /> : null}
      {comments.data && all.length === 0 ? <p className="hint">{t('work.comments.empty')}</p> : null}
      {comments.data && all.length > shown.length ? (
        <button type="button" className="more-button" onClick={() => setShowAll(true)}>
          {t('work.comments.earlier', { count: all.length - shown.length })}
        </button>
      ) : null}
      {comments.data ? (
        <ol className="comment-list">
          {shown.map((comment) => (
            <li key={comment.id} className="comment-item-wrap" data-comment-id={comment.id} tabIndex={-1}>
              {comment.id === firstNewId ? <div className="new-divider" role="separator">{t('work.comments.newFromHere', { count: newCount })}</div> : null}
              <div className="comment-item">
              <PersonAvatar userId={comment.authorId} name={comment.authorName ?? '?'} initial />
              <div>
                <div className="comment-head">
                  <AuthorCard workspaceId={workspaceId} userId={comment.authorId} name={comment.authorName ?? t('work.actor.unknown')} />
                  <time dateTime={comment.createdAt} title={formatDate(locale, { dateStyle: 'short', timeStyle: 'medium' }, new Date(comment.createdAt))}>
                    {formatMessageTime(comment.createdAt, locale)}
                  </time>
                  {comment.editedAt ? <small> · {t('work.comments.edited')}</small> : null}
                </div>
                {editing?.id === comment.id ? (
                  <TicketCommentEdit
                    key={editing.id}
                    comment={editing}
                    initialDraft={resumed ?? undefined}
                    keptBase={keptBase(editing.id)}
                    workspaceId={workspaceId}
                    onSave={(bodyMd, version, fileIds) => saveEdit(comment.id, bodyMd, version, fileIds)}
                    onCancel={() => finishEditing(comment.id)}
                  />
                ) : (
                  <div className="comment-text"><TicketMarkdownView source={comment.bodyMd} attachments={comment.attachments} /></div>
                )}
                <AttachmentList items={comment.attachments} />
                {editing?.id !== comment.id ? (
                  <KeptEditOffer part="comment" readOnly={projectArchived || !comment.canEdit} base={keptBase(comment.id)} onContinue={(kept) => { setResumed(kept.text); setEditing({ ...comment, bodyMd: kept.initial, version: kept.version }) }} />
                ) : null}
                {editing?.id !== comment.id && !projectArchived && (comment.canEdit || comment.canDelete) ? (
                  <div className="comment-actions">
                    {comment.canEdit ? (
                      <button type="button" className="link-button" data-edit-comment={comment.id} onClick={() => { const open = () => { setResumed(null); setEditing(comment) }; if (!focusKeptEdit(keptBase(comment.id), open)) open() }}>{t('work.comments.edit')}</button>
                    ) : null}
                    {comment.canDelete ? (
                      <button type="button" className="link-button" onClick={() => void removeComment(comment.id)}>{t('work.comments.delete')}</button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      {actionFailed ? <p className="board-error" role="alert">{t(actionFailed === 'archived' ? 'life.refused.project' : actionFailed === 'error' ? 'work.comments.actionError' : actionFailed)}</p> : null}
      {confirmDialog}
    </div>
  )
}

/** The question a changed comment edit asks before it is left, by Esc or by a navigation. */
const COMMENT_LEAVE: UnsavedCopy = {
  title: 'work.comments.leave.title',
  body: 'work.description.leave.body',
  keep: 'work.description.leave.keep',
  leave: 'work.description.leave.discard',
  saveAndLeave: 'work.description.leave.discard',
}

function TicketCommentEdit({ comment, initialDraft, keptBase, workspaceId, onSave, onCancel }: {
  comment: TicketComment
  initialDraft?: string
  keptBase: string | null
  workspaceId: string
  onSave: (markdown: string, version: number, fileIds: string[]) => Promise<EditResult>
  onCancel: () => void
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState(initialDraft ?? comment.bodyMd)
  const [base, setBase] = useState(comment)
  // Kept for as long as the edit is open and changed (C-5); the parent drops it when the edit ends.
  useEffect(() => { keepEdit(keptBase, { text: draft, initial: base.bodyMd, version: base.version }) }, [draft, base.bodyMd, base.version, keptBase])
  const [conflict, setConflict] = useState<{ latest: TicketComment } | null>(null)
  const shortConflict = useShortConflict()
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const editRef = useRef<MarkdownEditorHandle>(null)
  const { confirm, dialog: leaveDialog } = useConfirm()
  // Files added while editing, as in the comment box: attached ones (cards) and ones written into the text. They are
  // sent with the edit and bound by it; unsent ones are deleted when the edit closes.
  const { uploads, readyIds, failed: uploadFailed, blocking, addFiles, retry, remove, settle } = useFileUploads({ workspaceId, busy })
  const inlineFiles = useTicketMarkdownUploads(workspaceId, undefined, busy)
  const added = uploads.length > 0 || inlineFiles.uploads.length > 0
  const blank = draft.trim() === ''
  const uploading = blocking || inlineFiles.blocking
  const ready = !conflict && !shortConflict.marked(draft) && (!blank || base.attachments.length > 0 || readyIds.length > 0) && markdownFits(draft) && !uploading
  useEffect(() => { root.current?.scrollIntoView?.({ block: 'nearest' }) }, [])

  function resolveConflict(next: string) {
    if (!conflict) return
    setBase(conflict.latest)
    setDraft(next)
    setConflict(null)
  }

  // Escape leaves an unchanged edit at once and asks before it drops a changed text, as the description does.
  async function cancelByKey() {
    if (busy) return
    if (draft === base.bodyMd && !added) { onCancel(); return }
    const ok = await confirm({ title: t('work.comments.leave.title'), body: t('work.description.leave.body'), confirmLabel: t('work.description.leave.discard'), dismissLabel: t('work.description.leave.keep') })
    if (ok) onCancel()
  }

  const [saved, setSaved] = useState(false)
  useEffect(() => { if (saved && uploads.length === 0 && inlineFiles.uploads.length === 0) onCancel() }, [saved, uploads.length, inlineFiles.uploads.length]) // eslint-disable-line react-hooks/exhaustive-deps

  async function save() {
    if (!ready || saving.current) return
    const fileIds = [...readyIds, ...inlineFiles.readyIds()]
    if (draft === base.bodyMd && fileIds.length === 0) {
      onCancel()
      return
    }
    saving.current = true
    setBusy(true)
    try {
      const result = await onSave(draft, base.version, fileIds)
      if (result === 'saved') {
        // The files now belong to the comment: the edit closes once the emptied lists are drawn, so closing (which
        // removes unsent uploads) never asks to delete them.
        settle()
        inlineFiles.settle()
        setSaved(true)
      } else if (result !== 'failed') setConflict({ latest: result })
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  return (
    <div className="comment-edit" ref={root} onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || busy) return
      if (event.target instanceof Element && event.target.closest('dialog[open]')) return
      event.preventDefault()
      void cancelByKey()
    }}>
      {/* Back, Forward or an in-app navigation that closes the panel asks the same question as Esc (PFI-049). */}
      <UnsavedBlocker active={draft !== base.bodyMd || added} copy={COMMENT_LEAVE} leaves={leavesTicketPanel} leaveTone="danger" onLeave={onCancel} />
      <FileDropZone onFiles={addFiles} disabled={busy} className="comment-surface">
      <TicketMarkdownEditor
        ref={editRef}
        workspaceId={workspaceId}
        value={draft}
        onChange={setDraft}
        context="comment"
        toolbar="compact"
        attach={<AttachButton onFiles={(files) => { addFiles(files); editRef.current?.focus({ immediate: true }) }} disabled={busy} />}
        send={(
          <>
            <Button variant="ghost" onClick={onCancel} disabled={busy}>{t('edit.cancel')}</Button>
            <Button disabled={!ready || busy} onClick={() => void save()}>{t('work.comments.save')}</Button>
          </>
        )}
        label={t('work.comments.edit')}
        autoFocus
        disabled={busy}
        attachments={base.attachments}
        files={inlineFiles.provider}
        uploads={inlineFiles.uploads}
        onUploadsChange={inlineFiles.onUploadsChange}
        onSubmit={() => void save()}
        onCancel={() => void cancelByKey()}
        // M63: the same choice as a Doc; my text is never swapped for the latest without being asked.
        conflict={conflict ? {
          onReapply: () => {
            const merged = shortConflict.reapply(base.bodyMd, draft, conflict.latest.bodyMd)
            resolveConflict(merged.text)
            return merged
          },
          onDiscard: () => resolveConflict(conflict.latest.bodyMd),
        } : null}
      />
      <UploadCards items={uploads} busy={busy} onRetry={retry} onRemove={remove} />
      {uploadFailed || inlineFiles.failed ? <p className="board-error" role="alert">{t('composer.failedBlocks')}</p> : null}
      </FileDropZone>
      {leaveDialog}
    </div>
  )
}

/**
 * Brings a row into view, a row taller than its panel by its start, and does so again while sizes change after it (the
 * "to top" strip that comes with the scroll shortens the panel; an image loads). A row the list has not drawn yet is
 * waited for. All of it ends when the person does something; a scroll of theirs also stops the one on its way. The section
 * tabs stay on top of the panel, so a row starts below them. Returns how to end it sooner.
 */
function keepInView(find: () => HTMLElement | null, behavior: ScrollBehavior): () => void {
  let drawing: MutationObserver | undefined
  let sizes: ResizeObserver | undefined
  let panel: HTMLElement | null = null
  const acts = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
  const stop = (act?: Event) => {
    if (panel && (act?.type === 'wheel' || act?.type === 'touchstart')) panel.scrollTo?.({ top: panel.scrollTop, behavior: 'instant' })
    drawing?.disconnect()
    sizes?.disconnect()
    for (const act of acts) window.removeEventListener(act, stop, true)
  }
  const follow = (row: HTMLElement) => {
    panel = row.parentElement
    while (panel && !/auto|scroll/.test(getComputedStyle(panel).overflowY)) panel = panel.parentElement
    const show = () => {
      const tabs = row.closest('.ticket-section')?.querySelector<HTMLElement>(':scope > .tabs')
      const covered = tabs && getComputedStyle(tabs).position === 'sticky' ? tabs.offsetHeight : 0
      row.style.scrollMarginTop = `${String(covered)}px`
      const room = (panel?.clientHeight || window.innerHeight) - covered
      row.scrollIntoView?.({ block: row.getBoundingClientRect().height > room ? 'start' : 'nearest', behavior })
    }
    show()
    if (typeof ResizeObserver !== 'function') return
    sizes = new ResizeObserver(show)
    for (const element of [row, row.parentElement, panel]) if (element) sizes.observe(element)
  }
  for (const act of acts) window.addEventListener(act, stop, true)
  const row = find()
  if (row) follow(row)
  else {
    drawing = new MutationObserver(() => {
      const drawn = find()
      if (!drawn) return
      drawing?.disconnect()
      follow(drawn)
    })
    drawing.observe(document.body, { childList: true, subtree: true })
  }
  return stop
}

/** The comment box lives outside the scrolling area so it is always at the bottom of the panel. */
export function CommentComposer({ ticketId, workspaceId, projectId }: { ticketId: string; workspaceId: string; projectId?: string }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  // SI-12/M52: what is typed outlives a reload, a closed tab and the end of the session.
  const session = useSession()
  const [draft, setDraft, clearDraft] = useKeptDraft(commentDraftBase(session.data?.id, 'ticket', ticketId))
  useUnsent(`ticket:${ticketId}`, 'comment', draft)
  const [busy, setBusy] = useState(false)
  // M53: a Ticket the person can no longer see or comment on is said, not offered for another try.
  const [failed, setFailed] = useState<false | 'error' | 'lost' | 'offline' | 'accessEnded' | 'archived'>(false)
  const clearOffline = useCallback(() => setFailed((now) => (now === 'offline' ? false : now)), [])
  useClearWhenOnline(failed === 'offline', clearOffline)
  // "The Project is archived" is true only while it is (PFI-178): the line goes when the Project list, read again after the
  // refusal, says it is active; the text stays, any other failure stays, and the next send is the person's.
  const archivedAt = useRef(0)
  const space = useQuery({ ...queries.space(workspaceId), enabled: failed === 'archived' && Boolean(projectId) })
  const project = space.data?.projects.find((candidate) => candidate.id === projectId)
  const projectActive = Boolean(project) && !isArchived(project)
  useEffect(() => {
    if (failed === 'archived' && projectActive && space.dataUpdatedAt > archivedAt.current) setFailed(false)
  }, [failed, projectActive, space.dataUpdatedAt])
  const { uploads, readyIds, failed: uploadFailed, blocking, addFiles, retry, remove, settle } = useFileUploads({ workspaceId, busy })
  const inlineFiles = useTicketMarkdownUploads(workspaceId, undefined, busy)
  const running = useRef(false)
  const key = useRef<{ signature: string; key: string } | null>(null)
  // The box never takes the focus when the ticket opens: the panel's heading does (KB-PANEL). It is kept for the attach
  // button, which puts the caret back in the box after adding files.
  const focusEditor = useRef<MarkdownEditorHandle | null>(null)
  const editorRef = useCallback((editor: MarkdownEditorHandle | null) => {
    focusEditor.current = editor
  }, [])
  // A comment that was sent is brought into view, and the writing goes on in the box (PFI-362).
  const [posted, setPosted] = useState<string | null>(null)
  const composer = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (posted === null || busy) return
    setPosted(null)
    // A person who went on to another field or place while it was being sent keeps their focus.
    const active = document.activeElement
    const inBox = composer.current?.contains(active) === true
    if (focusIsLost() || inBox) focusEditor.current?.focus({ immediate: true })
    // Nor is the page moved under somebody who is typing elsewhere.
    else if (active instanceof Element && active.closest('input, textarea, select, [contenteditable="true"]')) return
    const still = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    stopKeeping.current()
    stopKeeping.current = keepInView(() => document.querySelector<HTMLElement>(`[data-comment-id="${posted}"]`), still ? 'auto' : 'smooth')
  }, [posted, busy])
  const stopKeeping = useRef<() => void>(() => undefined)
  useEffect(() => () => stopKeeping.current(), [])
  const blank = draft.trim() === ''
  const canSubmit = (!blank || readyIds.length > 0) && markdownFits(draft) && !busy && !blocking && !inlineFiles.blocking

  async function submit() {
    if (!canSubmit || running.current) return
    running.current = true
    setBusy(true)
    setFailed(false)
    const fileIds = [...readyIds, ...inlineFiles.readyIds()]
    const bodyMd = blank ? uploads.flatMap((file) => {
      if (!file.fileId || file.phase !== 'available') return []
      const link = fileMarkdown({ id: file.fileId, name: file.filename, kind: 'file' })
      return link ? [link] : []
    }).join('\n') : draft
    const signature = JSON.stringify({ bodyMd, fileIds })
    if (key.current?.signature !== signature) key.current = { signature, key: newIdempotencyKey() }
    try {
      const created = await api.createTicketComment(ticketId, bodyMd, fileIds, key.current.key)
      key.current = null
      clearDraft()
      settleUnsent(`ticket:${ticketId}`, 'comment', draft)
      settle()
      inlineFiles.settle()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.ticketComments(ticketId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.ticketActivity(ticketId) }),
      ])
      setPosted(created?.id ?? null)
    } catch (cause) {
      // The text stays in the box for another try.
      const ended = isApiError(cause) && (cause.status === 404 || cause.status === 403)
      // The Project was archived while the comment was being written: the text stays and the line says why (PFI-156).
      if (readOnlyRefusal(cause) === 'project') {
        markWorded(cause)
        archivedAt.current = Date.now()
        // Ask for the Project's state again: the refusal is the server's word, the list is how this screen learns the rest.
        void queryClient.invalidateQueries({ queryKey: queries.space(workspaceId).queryKey })
      }
      setFailed(readOnlyRefusal(cause) === 'project' ? 'archived' : ended ? 'accessEnded' : isOfflineRefusal(cause) ? 'offline' : noAnswer(cause) ? 'lost' : 'error')
      if (ended) void queryClient.invalidateQueries({ queryKey: queryKeys.ticket(ticketId) })
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  return (
    <form
      ref={composer}
      className="comment-form comment-composer"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <FileDropZone onFiles={addFiles} disabled={busy} className="comment-surface">
        <TicketMarkdownEditor
          ref={editorRef}
          workspaceId={workspaceId}
          value={draft}
          onChange={setDraft}
          onSubmit={() => void submit()}
          // Escape with something written keeps the text and the Ticket open, and the focus stays in the box (CC-29).
          // The text is kept as a draft (M52), files waiting to be sent are not. An empty box lets Escape close the Ticket.
          onCancel={blank && uploads.length === 0 && inlineFiles.uploads.length === 0 ? undefined : () => undefined}
          context="comment"
          toolbar="compact"
          attach={<AttachButton onFiles={(files) => { addFiles(files); focusEditor.current?.focus({ immediate: true }) }} disabled={busy} />}
          send={<Button type="submit" disabled={!canSubmit}>{t('work.comments.submit')}</Button>}
          disabled={busy}
          label={t('work.comments.placeholder')}
          placeholder={t('work.comments.placeholder')}
          files={inlineFiles.provider}
          uploads={inlineFiles.uploads}
          onUploadsChange={inlineFiles.onUploadsChange}
        />
        <UploadCards items={uploads} busy={busy} onRetry={retry} onRemove={remove} />
        {uploadFailed || inlineFiles.failed ? <p className="board-error" role="alert">{t('composer.failedBlocks')}</p> : null}
        {failed ? <p className="board-error" role="alert">{t(failed === 'archived' ? 'life.refused.project' : failed === 'accessEnded' ? 'work.comments.accessEnded' : failed === 'lost' ? 'lost.again' : 'work.comments.error')}</p> : null}
      </FileDropZone>
    </form>
  )
}
