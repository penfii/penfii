import { useEffect, useRef, useState } from 'react'
import { useInRouterContext } from 'react-router'
import { commentDraftBase, useKeptDraft } from '../../app/useKeptDraft'
import { dropKeptEdit, focusKeptEdit, keepEdit, keptEditBase, settleKeptEdit } from '../../app/keptEdit'
import { KeptEditOffer } from '../markdown-editor/KeptEditOffer'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { DocComment } from '@penfii/contracts'
import { api } from '../../api'
import { Button, useConfirm } from '../../design/ui'
import { ActionMenu, type ActionItem } from '../../design/ActionMenu'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { hasFreshQueryResult } from '../../data/queryRead'
import { isApiError } from '@penfii/api-client'
import { focusIsLost } from '../../design/focusMain'
import { MarkdownEditor } from '../markdown-editor/MarkdownEditor'
import type { MarkdownEditorHandle } from '../markdown-editor/types'
import { useShortConflict } from '../markdown-editor/conflict'
import type { Reapplied } from '../markdown-editor/restrictedMerge'
import { markdownFits } from '../work/ticketModel'
import { useKeepRowFocus } from '../work/useKeepRowFocus'
import { readOnlyRefusal } from '../spaces/lifecycle'
import { lifecycleMessageKey } from '../../ui/errorText'
import type { MessageKey } from '../../i18n/messages'
import { ArchivedDraft } from './ArchivedDraft'
import { DocMarkdown } from './DocMarkdown'
import { useDocProviders } from './markdownProviders'
import { focusEditButton } from '../comments/CommentEditBox'
import { AttachButton } from '../files/AttachButton'
import { AttachmentList, UploadCards } from '../files/AttachmentList'
import { FileDropZone } from '../files/FileDropZone'
import { useFileUploads } from '../files/useFileUploads'
import { LinkedComment } from '../comments/LinkedComment'
import { PersonAvatar } from '../people/faces'
import { QueryError } from '../../ui/QueryError'
import { noAnswer, useRetryKey } from '../../ui/lostAnswer'

/**
 * Comments of a page (`doc_comments`). They are a flat list with no anchor in the text. Anyone who can
 * read the page may comment; typing `@` offers members, and a picked name mentions that person.
 */
/** The server's limit for one Doc comment (`core/src/docs` MAX_COMMENT_BYTES). */
export const DOC_COMMENT_MAX_BYTES = 65_536

export function DocComments({
  workspaceId,
  docId,
  userId,
  canManage,
  refreshTick,
  onMakeTicket,
  projectArchived = false,
  projectTrashed = false,
}: {
  workspaceId: string
  docId: string
  userId: string
  canManage: boolean
  /** Changes when the co-editing socket says comments changed. */
  refreshTick: number
  /** The comment box is the writing surface while the page is not being edited. */
  /** "Create ticket" of a comment's menu: opens the common Ticket form from this comment. */
  onMakeTicket?: (comment: DocComment) => void | Promise<void>
  /** The page's Project is archived: nothing is saved there, so an edit that was kept is only shown. */
  projectArchived?: boolean
  /** With `projectArchived`: the Project is in the trash, which is the reason given. */
  projectTrashed?: boolean
}) {
  const { t, locale, num } = useI18n()
  const queryClient = useQueryClient()
  const comments = useQuery(queries.docComments(docId))
  const inRouter = useInRouterContext()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [removing, setRemoving] = useState<string | null>(null)
  // SI-12/M52: what is typed outlives a reload, a closed tab and the end of the session.
  const [draft, setDraft, clearDraft] = useKeptDraft(commentDraftBase(userId, 'doc', docId))
  const composerRef = useRef<MarkdownEditorHandle>(null)
  const [failed, setFailed] = useState<false | MessageKey>(false)
  // The line about an archived Project goes with the archiving.
  useEffect(() => { if (!projectArchived) setFailed((now) => (now === 'life.refused.project' ? false : now)) }, [projectArchived])
  // Edit and Delete are taken away when the Project is archived; the keyboard stays on their comment.
  useKeepRowFocus('[data-comment-id]')
  /** A write the Project's archiving (or its move to the trash) refused: said so, and the Project list is read again so that the actions follow. */
  function refused(cause: unknown, lost: MessageKey) {
    const archived = readOnlyRefusal(cause) === 'project'
    setFailed(lifecycleMessageKey(cause) ?? (noAnswer(cause) ? lost : 'docs.comments.error'))
    if (archived) void queryClient.invalidateQueries({ queryKey: queries.space(workspaceId).queryKey })
  }
  const [posting, setPosting] = useState(false)
  const { uploads, readyIds, failed: uploadFailed, blocking, addFiles, retry, remove, settle } = useFileUploads({ workspaceId, busy: posting })
  const blank = draft.trim() === ''
  const postingNow = useRef(false)
  const { keyFor, forget } = useRetryKey()
  const post = useMutation({
    mutationFn: () => api.createDocComment(docId, draft, readyIds, keyFor({ draft, readyIds })),
    onSuccess: async () => {
      forget()
      clearDraft()
      settle()
      await refresh()
    },
    // The text stays in the box for another try.
    onError: (cause) => refused(cause, 'lost.again'),
    onSettled: () => { postingNow.current = false },
  })
  const busy = post.isPending
  useEffect(() => setPosting(busy), [busy])
  const [editing, setEditing] = useState<{ id: string; draft: string; initial: string; version: number; conflict?: number } | null>(null)
  // C-5: the unsaved text of an edit, kept per tab with the version it started from; it ends with the edit (saved or cancelled).
  const keptBase = (commentId: string) => keptEditBase(userId, 'doc-comment', commentId)
  const editingBefore = useRef<string | null>(null)
  useEffect(() => {
    const before = editingBefore.current
    if (before !== null && before !== editing?.id) dropKeptEdit(keptBase(before))
    editingBefore.current = editing?.id ?? null
    if (editing) keepEdit(keptBase(editing.id), { text: editing.draft, initial: editing.initial, version: editing.version })
  }, [editing]) // eslint-disable-line react-hooks/exhaustive-deps
  const shortConflict = useShortConflict()
  const [saving, setSaving] = useState(false)
  const savingNow = useRef(false)
  const listRef = useRef<HTMLOListElement>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const { mentions } = useDocProviders(workspaceId)
  useEffect(() => {
    if (refreshTick > 0) void queryClient.invalidateQueries({ queryKey: queryKeys.docComments(docId) })
  }, [refreshTick, docId, queryClient])

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.docComments(docId) })
  }

  // Ctrl+Enter keeps the keyboard in the box: the box is off while the comment is on its way, which drops focus.
  const keyboardSent = useRef(false)
  useEffect(() => {
    if (busy || !keyboardSent.current) return
    keyboardSent.current = false
    if (focusIsLost()) composerRef.current?.focus({ immediate: true })
  }, [busy])

  function submit() {
    if ((blank && readyIds.length === 0) || !markdownFits(draft, DOC_COMMENT_MAX_BYTES) || postingNow.current || blocking) return
    postingNow.current = true
    setFailed(false)
    post.mutate()
  }

  /** Back from the editor: the keyboard returns to the comment's Edit link, where it was. */
  function finishEditing(commentId: string) {
    setEditing(null)
    focusEditButton(listRef.current, commentId)
  }

  /** True when the edit is saved (the files added to it now belong to the comment) or there was nothing to save. */
  async function saveEdit(comment: DocComment, fileIds: string[]): Promise<boolean> {
    if (!editing || editing.id !== comment.id || editing.conflict !== undefined || savingNow.current) return false
    if (editing.draft === editing.initial && fileIds.length === 0) return true
    if (!editing.draft.trim() && !comment.attachments?.length && fileIds.length === 0) return false
    if (!markdownFits(editing.draft, DOC_COMMENT_MAX_BYTES) || shortConflict.marked(editing.draft)) return false
    savingNow.current = true
    setSaving(true)
    setFailed(false)
    try {
      await api.editDocComment(docId, comment.id, editing.draft, editing.version, fileIds)
      settleKeptEdit(keptBase(comment.id))
      void refresh()
      return true
    } catch (error) {
      if (readOnlyRefusal(error) === null && isApiError(error) && (error.status === 409 || error.code === 'restricted_token_invalid')) {
        // The text stays as written, hidden references included; the Editor offers the choice (M63).
        setEditing({ ...editing, conflict: 1 })
      } else refused(error, 'lost.save')
      return false
    } finally {
      savingNow.current = false
      setSaving(false)
    }
  }

  /** My edit re-applied on top of the latest comment (hidden references carried), or dropped for it once asked (M63). */
  async function resolveEdit(reapply: boolean): Promise<Reapplied | null> {
    if (!editing) return null
    const previousUpdatedAt = comments.dataUpdatedAt
    const fresh = await comments.refetch({ cancelRefetch: false })
    if (!hasFreshQueryResult(fresh, previousUpdatedAt) || !fresh.isSuccess) { setFailed('docs.comments.error'); return null }
    const comment = fresh.data.items.find((item) => item.id === editing.id)
    if (!comment) { setEditing(null); return null }
    const merged = reapply ? shortConflict.reapply(editing.initial, editing.draft, comment.bodyMd) : null
    setEditing({ id: comment.id, draft: merged ? merged.text : comment.bodyMd, initial: comment.bodyMd, version: comment.version })
    return merged
  }

  async function removeComment(commentId: string) {
    if (removing) return
    const ok = await confirm({ title: t('docs.comments.deleteTitle'), body: t('docs.comments.deleteConfirm'), confirmLabel: t('docs.delete') })
    if (!ok) return
    setFailed(false)
    setRemoving(commentId)
    try {
      await api.deleteDocComment(docId, commentId)
      await refresh()
    } catch (cause) {
      refused(cause, 'lost.done')
    } finally {
      setRemoving(null)
    }
  }

  /** What a comment's menu offers. Nothing is changed in an archived Project; a Ticket can still be made, in a live one. */
  function actionsOf(comment: DocComment): ActionItem[] {
    return [
      ...(onMakeTicket ? [{ key: 'ticket', label: t('work.create.fromDoc.menu'), onSelect: () => onMakeTicket(comment) }] : []),
      ...(!projectArchived && comment.authorId === userId ? [{ key: 'edit', label: t('docs.comments.edit'), onSelect: () => { const open = () => setEditing({ id: comment.id, draft: comment.bodyMd, initial: comment.bodyMd, version: comment.version }); if (!focusKeptEdit(keptBase(comment.id), open)) open() } }] : []),
      ...(!projectArchived && (comment.authorId === userId || canManage) ? [{ key: 'delete', label: t('docs.delete'), danger: true, disabled: removing !== null, onSelect: () => void removeComment(comment.id) }] : []),
    ]
  }

  return (
    <section ref={sectionRef} className="doc-comments" aria-label={t('docs.comments.title')}>
      {confirmDialog}
      <h2>{t('docs.comments.title')}{comments.data ? <span className="count-pill">{num(comments.data.items.length)}</span> : null}</h2>
      {inRouter ? <LinkedComment list={sectionRef} ids={comments.data?.items.map((comment) => comment.id) ?? []} query={comments} scope={docId} message={t('docs.comments.gone')} yieldToPanel /> : null}
      {comments.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {comments.isError ? <QueryError query={comments} message={t('docs.comments.loadError')} compact /> : null}
      {comments.data?.items.length === 0 ? <p className="hint">{t('docs.comments.empty')}</p> : null}
      {comments.data ? (
        <ol className="comment-list" ref={listRef}>
          {comments.data.items.map((comment: DocComment) => (
            <li key={comment.id} className="comment-item" data-comment-id={comment.id} tabIndex={-1}>
              <PersonAvatar userId={comment.authorId} name={comment.authorName} initial />
              <div>
                <p className="comment-head">
                  <strong>{comment.authorName}</strong>
                  <time dateTime={comment.createdAt}>{formatMessageTime(comment.createdAt, locale)}</time>
                  {comment.editedAt ? <small> · {t('docs.comments.edited')}</small> : null}
                </p>
                {editing?.id === comment.id ? (
                  <DocCommentEdit
                    workspaceId={workspaceId}
                    comment={comment}
                    draft={editing.draft}
                    inConflict={editing.conflict !== undefined}
                    saving={saving}
                    mentions={mentions}
                    onDraft={(draft) => setEditing({ ...editing, draft })}
                    onSave={(fileIds) => saveEdit(comment, fileIds)}
                    onClose={() => finishEditing(comment.id)}
                    onResolve={resolveEdit}
                  />
                ) : (
                  <div className="comment-text"><DocMarkdown workspaceId={workspaceId} source={comment.bodyMd} context="conversation" density="compact" headingIdPrefix={`comment-${comment.id}-`} anchorPrefix={`doc-${docId}-`} /></div>
                )}
                <AttachmentList items={comment.attachments ?? []} />
                {editing?.id !== comment.id && comment.authorId === userId ? (
                  <KeptEditOffer part="comment" readOnly={projectArchived} base={keptBase(comment.id)} onContinue={(kept) => setEditing({ id: comment.id, draft: kept.text, initial: kept.initial, version: kept.version })} />
                ) : null}
                {editing?.id !== comment.id && actionsOf(comment).length > 0 ? (
                  <div className="comment-actions">
                    <ActionMenu
                      label={t('docs.comments.actions', { name: comment.authorName })}
                      triggerProps={{ 'data-edit-comment': comment.id }}
                      items={actionsOf(comment)}
                    />
                  </div>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      {/* Nothing is posted in an archived Project: no box, and what was being written is kept to be copied (PFI-299). */}
      {projectArchived ? (
        <>
          <p className="board-note" role="note">{t(projectTrashed ? 'docs.comments.trashed' : 'life.banner.project')}</p>
          {blank ? null : <ArchivedDraft text={draft} trashed={projectTrashed} />}
          {failed ? <p className="board-error" role="alert">{t(failed)}</p> : null}
        </>
      ) : (
      <form
        className="comment-form"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <FileDropZone onFiles={addFiles} disabled={busy} className="comment-surface">
        <MarkdownEditor
          ref={composerRef}
          context="comment"
          toolbar="compact"
          attach={<AttachButton onFiles={(files) => { addFiles(files); composerRef.current?.focus({ immediate: true }) }} disabled={busy} />}
          send={<Button type="submit" disabled={(blank && readyIds.length === 0) || !markdownFits(draft, DOC_COMMENT_MAX_BYTES) || busy || blocking}>{t('docs.comments.submit')}</Button>}
          disabled={busy}
          value={draft}
          onChange={setDraft}
          onSubmit={() => {
            submit()
            keyboardSent.current = postingNow.current
          }}
          submit="mod-enter"
          mentions={mentions}
          maxBytes={DOC_COMMENT_MAX_BYTES}
          renderPreview={(source, context) => <DocMarkdown workspaceId={workspaceId} source={source} context={context} density="compact" />}
          label={t('docs.comments.placeholder')}
          placeholder={t('docs.comments.placeholder')}
        />
        <UploadCards items={uploads} busy={busy} onRetry={retry} onRemove={remove} />
        {uploadFailed ? <p className="board-error" role="alert">{t('composer.failedBlocks')}</p> : null}
        {failed ? <p className="board-error" role="alert">{t(failed)}</p> : null}
        </FileDropZone>
      </form>
      )}
    </section>
  )
}

/**
 * Editing one's own comment, as a Ticket comment's edit does (area 4 item 2): the comment's files stay, and files can be
 * added by the button, a drop or a paste; they are sent with the edit and bound by it. Closing with added files that were
 * not saved asks first, since they would be removed.
 */
function DocCommentEdit({ workspaceId, comment, draft, inConflict, saving, mentions, onDraft, onSave, onClose, onResolve }: {
  workspaceId: string
  comment: DocComment
  draft: string
  inConflict: boolean
  saving: boolean
  mentions: ReturnType<typeof useDocProviders>['mentions']
  onDraft: (draft: string) => void
  onSave: (fileIds: string[]) => Promise<boolean>
  onClose: () => void
  onResolve: (reapply: boolean) => Promise<Reapplied | null>
}) {
  const { t } = useI18n()
  const editRef = useRef<MarkdownEditorHandle>(null)
  const { confirm, dialog } = useConfirm()
  const { uploads, readyIds, failed: uploadFailed, blocking, addFiles, retry, remove, settle } = useFileUploads({ workspaceId, busy: saving })
  const hasFiles = (comment.attachments?.length ?? 0) > 0 || readyIds.length > 0
  const ready = !saving && !inConflict && !blocking && (draft.trim() !== '' || hasFiles) && markdownFits(draft, DOC_COMMENT_MAX_BYTES)

  // Saved: the files now belong to the comment. The edit closes once the emptied list is drawn, so closing (which removes
  // unsent uploads) never sees them.
  const [saved, setSaved] = useState(false)
  useEffect(() => { if (saved && uploads.length === 0) onClose() }, [saved, uploads.length]) // eslint-disable-line react-hooks/exhaustive-deps

  async function save() {
    if (!ready) return
    if (await onSave(readyIds)) {
      settle()
      setSaved(true)
    }
  }

  async function close() {
    if (saving) return
    if (uploads.length > 0) {
      const ok = await confirm({
        title: t('docs.comments.dropFilesTitle'),
        body: t('docs.comments.dropFilesBody', { count: uploads.length }),
        confirmLabel: t('docs.comments.dropFilesConfirm'),
        dismissLabel: t('docs.comments.dropFilesKeep'),
      })
      if (!ok) return
    }
    onClose()
  }

  return (
    <FileDropZone onFiles={addFiles} disabled={saving} className="comment-surface">
      {dialog}
      <MarkdownEditor
        ref={editRef}
        value={draft}
        onChange={onDraft}
        context="comment"
        submit="mod-enter"
        label={t('docs.comments.edit')}
        autoFocus
        disabled={saving}
        toolbar="compact"
        attach={<AttachButton onFiles={(files) => { addFiles(files); editRef.current?.focus({ immediate: true }) }} disabled={saving} />}
        send={(
          <>
            <Button variant="ghost" disabled={saving} onClick={() => void close()}>{t('edit.cancel')}</Button>
            <Button disabled={!ready} onClick={() => void save()}>{t('docs.comments.save')}</Button>
          </>
        )}
        mentions={mentions}
        maxBytes={DOC_COMMENT_MAX_BYTES}
        onSubmit={() => void save()}
        onCancel={() => void close()}
        renderPreview={(source, context) => <DocMarkdown workspaceId={workspaceId} source={source} context={context} density="compact" />}
        conflict={inConflict ? { onReapply: () => onResolve(true), onDiscard: () => void onResolve(false) } : null}
      />
      <UploadCards items={uploads} busy={saving} onRetry={retry} onRemove={remove} />
      {uploadFailed ? <p className="board-error" role="alert">{t('composer.failedBlocks')}</p> : null}
    </FileDropZone>
  )
}
