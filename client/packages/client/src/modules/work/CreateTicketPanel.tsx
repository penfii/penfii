import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react'
import { flushSync } from 'react-dom'
import { useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { HierarchyKind, ProjectBoard, Ticket } from '@penfii/contracts'
import { Button, Dialog, Field } from '../../design/ui'
import { TICKET_TITLE_MAX } from '../../ui/fieldLimits'
import { useSession } from '../identity'
import { ResizeHandle, type PaneControls } from '../../shell/ResizeHandle'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { ownDraft } from '../../app/tabDrafts'
import { CreateChoices, CreateProperties } from './CreateFields'
import { CreateTemplates } from './CreateTemplates'
import { useCreateTemplates } from './useCreateTemplates'
import type { CreateContext } from './panelParam'
import { withoutDerived } from './fromDoc'
import { DocSourceBar, useDocDerived } from './DocSourceBar'
import { clearTicketDraft, discardTicketDraft, findOtherTicketDraft, restorable, settleTicketDraft, takeTicketDraft, parseTicketDraft, ticketDraftKey, writeTicketDraft } from './ticketDraft'
import { refreshTicket } from './refresh'
import { allTickets, markdownFits } from './ticketModel'
import { TicketMarkdownEditor, useTicketMarkdownUploads } from './TicketMarkdown'
import { useProjectContext } from './useProjectContext'
import { touch } from './templateApply'
import { CreateLeaving } from './CreateLeaveDialogs'
import { useCreateLeave } from './useCreateLeave'
import { useCreateSubmit } from './useCreateSubmit'
import { CreateDraftNotices } from './CreateDraftNotices'
import { useKeptDraft } from './useKeptDraft'
import { formFacts, formFromDraft, formSignature, initialForm, NO_DOC_SOURCE, TOUCH_OF, withBoardAdded, type Form } from './createFormModel'
import { CloseIcon } from '../../design/icons'
import { AttachButton } from '../files/AttachButton'
import { UploadCards } from '../files/AttachmentList'
import { FileDropZone } from '../files/FileDropZone'
import { useFileUploads } from '../files/useFileUploads'
import { lostRead } from '../../ui/QueryError'
import { focusIsLost } from '../../design/focusMain'

/**
 * The one way to make a Ticket. Everything that can be set at creation is set here, so a new
 * Ticket is complete when it appears. The Project (and often the parent or channel) comes from
 * where Create was opened. A new Ticket always starts in the Project's initial state.
 */
export function CreateTicketPanel({
  context,
  onClose,
  onCreated,
  onOpenTicket,
  pane,
}: {
  context: CreateContext
  onClose: () => void
  onCreated: (ticket: Ticket) => void
  /** Shows a Ticket made here ("Open" beside the result of Create another). */
  onOpenTicket?: (ticket: Ticket) => void
  pane?: PaneControls
}) {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const queryClient = useQueryClient()
  // Every way of closing (Esc, ×, Cancel, ← Back) goes through the form, which knows about attachments and the draft.
  const closeGuard = useRef<(() => void) | null>(null)
  const requestClose = () => (closeGuard.current ?? onClose)()
  const { board, context: project, ready } = useProjectContext(context.projectId)
  // The kept draft is looked up under the signed-in person's id (the shell has read it long before a panel opens).
  const session = useSession()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const channels = useMemo(() => (space.data?.channels ?? []).filter((channel) => channel.projectId === context.projectId), [space.data, context.projectId])

  const header = (
    <div className="ticket-panel-head">
      <div className="head-cluster">
        <button type="button" className="btn btn-ghost panel-back" onClick={requestClose}>← {t('work.panel.back')}</button>
        <strong className="create-heading">{t('work.create.title')}</strong>
      </div>
      <button type="button" className="icon-button panel-close" aria-label={t('work.panel.close')} onClick={requestClose}><CloseIcon /></button>
    </div>
  )
  let body
  if (lostRead(board)) {
    body = (
      <p className="hint" role="alert">
        {isApiError(board.error) && board.error.status === 403 ? t('projects.boardPermissionError') : t('work.panel.error')}{' '}
        <Button variant="secondary" onClick={() => void board.refetch()}>{t('work.panel.retry')}</Button>
      </p>
    )
  } else if (!project || !ready || space.isPending) {
    body = <p className="hint" role="status">{t('work.panel.loading')}</p>
  } else if (!project.board.canEdit) {
    body = <p className="board-note" role="note">{t('work.create.noAccess')}</p>
  } else {
    body = (
      <CreateForm
        key={context.projectId}
        projectId={context.projectId}
        context={context}
        ctx={project}
        channels={channels.map((channel) => ({ id: channel.id, name: channel.name }))}
        onCancel={onClose}
        closeGuard={closeGuard}
        userId={session.data?.id}
        onOpenTicket={onOpenTicket}
        onCreated={(ticket, another) => {
          const current = queryClient.getQueryData<ProjectBoard>(queryKeys.projectBoard(context.projectId))
          if (current) queryClient.setQueryData(queryKeys.projectBoard(context.projectId), withBoardAdded(current, ticket))
          void refreshTicket(queryClient, ticket.id, context.projectId)
          if (!another) onCreated(ticket)
        }}
      />
    )
  }
  return (
    <aside className="detail-panel ticket-panel create-panel" aria-label={t('work.create.title')} onKeyDown={(event) => {
      // A question asked inside the panel (its own dialog) answers its own Esc.
      if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229 && !(event.target instanceof Element && event.target.closest('dialog'))) {
        // The close may open a question; the browser's own Esc handling must not answer it in the same keypress.
        event.preventDefault()
        requestClose()
      }
    }}>
      {pane ? <ResizeHandle pane={pane} label={t('work.create.resize')} resetLabel={t('layout.resetWidth')} /> : null}
      {header}
      <div className="create-body">{body}</div>
    </aside>
  )
}

function CreateForm({
  projectId,
  context,
  ctx,
  channels,
  onCancel,
  onCreated,
  closeGuard,
  userId,
  onOpenTicket,
}: {
  projectId: string
  context: CreateContext
  ctx: NonNullable<ReturnType<typeof useProjectContext>['context']>
  channels: Array<{ id: string; name: string }>
  onCancel: () => void
  onCreated: (ticket: Ticket, another: boolean) => void
  closeGuard: MutableRefObject<(() => void) | null>
  /** Whose draft this is; without it (no session) nothing is kept. */
  userId: string | undefined
  onOpenTicket?: (ticket: Ticket) => void
}) {
  const { t } = useI18n()
  const session = useSession()
  const { workspaceId = '' } = useParams()
  const draftKey = userId ? ticketDraftKey(userId, workspaceId, projectId, { messageId: context.source?.messageId, docSelKey: context.docSource?.selKey, parentId: context.parentId }) : null
  // What the form starts with when nothing is kept; the draft is compared against it and Discard returns to it.
  const baseline = useRef<Form>(initialForm(context, ctx.board))
  /** What a kept draft may still hold: ids that exist where the form is opened. */
  const validNow = () => ({
    labelIds: new Set(ctx.labels.map((item) => item.id)),
    memberIds: new Set(ctx.members.map((item) => item.userId)),
    typeIds: new Set(ctx.types.map((item) => item.id)),
    ticketIds: new Set(allTickets(ctx.board).map((item) => item.id)),
    channelIds: new Set(channels.map((item) => item.id)),
  })
  const kept = useKeptDraft({ draftKey, baseline, validNow })
  const { restored, setRestored, offered, setOffered, form, setForm, legacy } = kept

  const [another, setAnother] = useState(false)
  const [busy, setBusy] = useState(false)
  const inlineFiles = useTicketMarkdownUploads(workspaceId, undefined, busy)
  const { uploads, readyIds, failed: uploadFailed, blocking, addFiles, retry, remove, settle } = useFileUploads({ workspaceId, busy })
  const [created, setCreated] = useState<Ticket | null>(null)
  const [titleTouched, setTitleTouched] = useState(false)
  // Leaving the title says it is missing only once the person typed in it since the form was (re)started (PR-08): an
  // emptied form for the next Ticket blames nobody until Create is tried.
  const titleTyped = useRef(false)
  const attachments = uploads.filter((item) => item.phase !== 'failed').length + inlineFiles.uploads.length + Number(inlineFiles.blocking)
  // Draft keeping: what is on disk now (so a restored draft that is not edited keeps its age), whether storage accepted it,
  // and whether the form is done with it (created, or navigating on after the person chose to leave).
  const savedSignature = useRef(formSignature(restored ? formFromDraft(restored.draft) : baseline.current, 0))
  const [storageFailed, setStorageFailed] = useState(false)
  const finished = useRef(false)
  const bypass = useRef(false)
  const [discarding, setDiscarding] = useState(false)
  const changed = formSignature(form, attachments) !== formSignature(baseline.current, 0)
  const changedNow = useRef(changed)
  changedNow.current = changed
  // A fresh form opens the editor on Write again and clears its upload error state.
  const [editorSeed, setEditorSeed] = useState(0)
  const reseed = useCallback(() => setEditorSeed((seed) => seed + 1), [])
  const docDerived = useDocDerived({ source: context.docSource ?? NO_DOC_SOURCE, projectId, form, setForm, reseed, enabled: context.docSource !== undefined })
  // The editor reports a value it was given too (when it opens); only a change from what the form holds is the person's edit.
  const changeDescription = useCallback((descriptionMd: string) => setForm((current) => {
    if (current.descriptionMd === descriptionMd) return current
    const prov = touch({ filled: current.templateFilled, touched: current.templateTouched }, 'description')
    return { ...current, descriptionMd, templateFilled: prov.filled, templateTouched: prov.touched }
  }), [setForm])
  const latest = useRef({ form, attachments })
  latest.current = { form, attachments }

  /** Writes the draft (or removes it when the form is back at its start). Returns false when storage refused it. */
  function persist(): boolean {
    if (!draftKey || finished.current) return true
    const { form: current, attachments: files } = latest.current
    const signature = formSignature(current, files)
    if (signature === savedSignature.current) return true
    if (legacy) return false
    if (signature === formSignature(baseline.current, 0)) {
      clearTicketDraft(draftKey)
      savedSignature.current = signature
      return true
    }
    const ok = writeTicketDraft(draftKey, { ...current, hadAttachments: files > 0, updatedAt: Date.now() })
    if (ok) savedSignature.current = signature
    return ok
  }
  const persistRef = useRef(persist)
  persistRef.current = persist
  useEffect(() => {
    const timer = setTimeout(() => setStorageFailed(!persistRef.current()), 300)
    return () => clearTimeout(timer)
  }, [form, attachments])
  const leaving = useCreateLeave({ draftKey, context, projectId, form: { latest, baseline, finished, bypass }, save: () => persistRef.current(), changed, storageFailed, attachments, busy, onCancel })
  closeGuard.current = leaving.requestClose
  useEffect(() => {
    if (restored) titleRef.current?.setSelectionRange(form.title.length, form.title.length)
    // Only when the form opens: the caret goes to the end of the restored title.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const taking = useRef(false)
  async function takeOffered() {
    if (!offered || !draftKey || taking.current) return
    taking.current = true
    // Not over what is typed while it changes hands; laid into the form in the same step as it becomes this tab's.
    const taken = await takeTicketDraft(draftKey, offered.tab, {
      onlyIf: () => !changedNow.current,
      onTaken: (raw) => flushSync(() => {
        const next = restorable(parseTicketDraft(raw) ?? offered.draft, validNow())
        const nextForm = formFromDraft(next.draft)
        savedSignature.current = formSignature(nextForm, 0)
        setOffered(null)
        setRestored(next)
        setForm(nextForm)
        setEditorSeed((seed) => seed + 1)
      }),
    })
    taking.current = false
    // Its tab came back, or another tab took it: offer what there is now.
    if (!taken && !ownDraft(draftKey)) setOffered(await findOtherTicketDraft(draftKey))
  }
  async function discardOfferedDraft() {
    if (!offered || !draftKey) return
    const removed = await discardTicketDraft(draftKey, offered.tab, offered.raw)
    setOffered(removed ? null : await findOtherTicketDraft(draftKey))
  }

  function discard() {
    if (draftKey) clearTicketDraft(draftKey)
    savedSignature.current = formSignature(baseline.current, attachments)
    setRestored(null)
    inlineFiles.discard()
    setForm(baseline.current)
    setEditorSeed((seed) => seed + 1)
    setTitleTouched(false)
    titleTyped.current = false
    setDiscarding(false)
    setStorageFailed(false)
    setTimeout(() => titleRef.current?.focus())
  }
  const titleRef = useRef<HTMLInputElement>(null)
  // The title takes no typing while Create is on its way: what was typed then went with the form when the answer came.
  // A form that stays (the next Ticket is written, or the create was refused) gets the keyboard back there.
  const formRef = useRef<HTMLFormElement>(null)
  const wasBusy = useRef(false)
  useEffect(() => {
    if (wasBusy.current && !busy && !finished.current && (focusIsLost() || formRef.current?.contains(document.activeElement))) titleRef.current?.focus()
    wasBusy.current = busy
  }, [busy])
  const facts = formFacts(form, ctx.board)
  const { initialState, parent, subtaskNeedsParent, titleMissing, estimateInvalid } = facts
  const canSubmit = !titleMissing && !subtaskNeedsParent && !estimateInvalid && !busy && !blocking && !inlineFiles.blocking && !legacy && markdownFits(form.descriptionMd) && initialState !== undefined
  const optionsOpen = Boolean(context.parentId || context.kind || context.channelId)

  const templates = useCreateTemplates({ projectId, context, board: ctx.board, fresh: !restored, latest, baseline, savedSignature, setForm, reseed })

  function patch(next: Partial<Form>) {
    setForm((current) => {
      let prov = { filled: current.templateFilled, touched: current.templateTouched }
      for (const key of Object.keys(next)) {
        const field = TOUCH_OF[key]
        if (field) prov = touch(prov, field)
      }
      return { ...current, ...next, templateFilled: prov.filled, templateTouched: prov.touched }
    })
  }

  function changeKind(kind: HierarchyKind) {
    // Changing the kind can make the parent or channel invalid; start those fresh.
    setForm((current) => ({ ...current, kind, parentId: null, channelId: kind === 'EPIC' ? null : current.channelId }))
  }

  function changeParent(parentId: string | null) {
    const chosen = parentId ? allTickets(ctx.board).find((item) => item.id === parentId) : undefined
    setForm((current) => ({ ...current, parentId, channelId: current.kind === 'SUBTASK' && chosen ? chosen.channelId : current.channelId }))
  }

  /** The Ticket is made: the draft is done with, and the form is ready for the next one or finished. */
  function made(ticket: Ticket) {
    // The Ticket exists: its draft is done with, wherever the form goes next.
    if (draftKey) settleTicketDraft(draftKey)
    setRestored(null)
    if (another) {
      const next = { ...initialForm(context, ctx.board), kind: form.kind, parentId: form.parentId, channelId: form.channelId, assigneeId: form.assigneeId, priority: form.priority, typeId: form.typeId, labelIds: form.labelIds }
      // What is kept for the next Ticket is the new start, not an unsaved edit.
      baseline.current = next
      savedSignature.current = formSignature(next, 0)
      setForm(next)
      setEditorSeed((seed) => seed + 1)
      setCreated(ticket)
      setTitleTouched(false)
      titleTyped.current = false
    } else {
      finished.current = true
      bypass.current = true
    }
    onCreated(ticket, another)
  }

  const { submit, error } = useCreateSubmit({
    projectId,
    context,
    form,
    facts,
    ready: canSubmit,
    title: { ref: titleRef, tried: () => setTitleTouched(true) },
    files: { ids: () => [...readyIds, ...inlineFiles.readyIds()], settle: () => { settle(); inlineFiles.settle() } },
    docDerived,
    setBusy,
    onStart: () => setCreated(null),
    onMade: made,
  })

  function onKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    // The description editor answers its own Ctrl+Enter (and marks it handled); the form must not submit a second time.
    if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('.md-editor'))) return
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      void submit()
    }
  }

  return (
    <form
      ref={formRef}
      className="create-form"
      noValidate
      onKeyDown={onKeyDown}
      onSubmit={(event) => {
        event.preventDefault()
        // A form inside the description (the editor's link box) has its own submit, and React passes it on to this
        // handler too: only this form's own submit creates the Ticket.
        if (event.target !== event.currentTarget) return
        void submit()
      }}
    >
      <div className="create-fields">
      <CreateTemplates templates={templates} currentId={form.templateId} busy={busy} />
      <CreateChoices form={form} facts={facts} busy={busy} onKind={changeKind} onParent={changeParent} />
      <CreateDraftNotices kept={kept} changed={changed} busy={busy} onTake={() => void takeOffered()} onDiscardOffered={() => void discardOfferedDraft()} onDiscard={() => setDiscarding(true)} />
      {storageFailed ? <p className="board-error" role="alert">{t('work.draft.storageFailed')}</p> : null}
      {context.source ? <p className="create-for" role="note">{t('work.create.fromChat')}</p> : null}
      {context.docSource ? (
        <DocSourceBar
          source={context.docSource}
          projectId={projectId}
          state={docDerived.state}
          onRetake={docDerived.retake}
          onRecheck={docDerived.recheck}
          typed={() => (docDerived.record ? withoutDerived(form, docDerived.record.derived) : form)}
          beforeSwitch={() => { finished.current = true; bypass.current = true }}
          sourceTitle={docDerived.held ? (docDerived.record?.docTitle ?? null) : null}
        />
      ) : null}
      {parent ? <p className="create-for" role="note">{t('work.create.forParent', { key: parent.key, title: parent.title })}</p> : null}
      <Field label={`${t('work.field.title')} *`} error={titleTouched && titleMissing ? t('work.create.titleRequired') : null} limit={{ value: form.title, max: TICKET_TITLE_MAX }}>
        <input
          ref={titleRef}
          autoFocus
          required
          disabled={busy}
          aria-invalid={titleTouched && titleMissing}
          placeholder={t('work.quick.placeholder')}
          value={form.title}
          onChange={(event) => {
            titleTyped.current = true
            patch({ title: event.target.value })
          }}
          onBlur={() => {
            if (titleTyped.current) setTitleTouched(true)
          }}
        />
      </Field>
      <FileDropZone onFiles={addFiles} disabled={busy} className="create-drop">
        <div className="field">
          <span>{t('work.field.description')}</span>
          <div className="create-description">
            <TicketMarkdownEditor
              key={editorSeed}
              value={form.descriptionMd}
              workspaceId={workspaceId}
              context="ticket-create"
              toolbar="full"
              label={t('work.field.description')}
              disabled={busy || Boolean(legacy)}
              onChange={changeDescription}
              onSubmit={() => void submit()}
              onCancel={() => titleRef.current?.focus()}
              files={inlineFiles.provider}
              uploads={inlineFiles.uploads}
              onUploadsChange={inlineFiles.onUploadsChange}
            />
          </div>
        </div>
        <UploadCards items={uploads} busy={busy} onRetry={retry} onRemove={remove} />
        {uploadFailed || inlineFiles.failed ? <p className="board-error" role="alert">{t('composer.failedBlocks')}</p> : null}
        <div className="attachment-actions"><AttachButton onFiles={addFiles} disabled={busy} /></div>
      </FileDropZone>

      <CreateProperties form={form} facts={facts} ctx={ctx} projectId={projectId} channels={channels} busy={busy} userId={session.data?.id} open={optionsOpen} patch={patch} setForm={setForm} />

      </div>
      <div className="create-footer">
      {created ? (
        <p className="create-result" role="status">
          {t('work.create.created', { key: created.key })}
          {onOpenTicket ? <> · <button type="button" className="link-button" onClick={() => onOpenTicket(created)}>{t('work.create.open')}</button></> : null}
        </p>
      ) : null}
      {error ? <p className="board-error" role="alert">{error}</p> : null}
      <div className="create-actions">
        <label className="board-toggle">
          <input type="checkbox" checked={another} onChange={(event) => setAnother(event.target.checked)} />
          {t('work.create.another')}
        </label>
        <small className="field-hint create-shortcut keyboard-hint">{t('work.create.hint')}</small>
        <span className="create-buttons">
          <Button type="button" variant="secondary" onClick={leaving.requestClose}>{t('goBack')}</Button>
          <Button type="submit" disabled={!canSubmit}>{busy ? t('loading') : t('work.create.submit')}</Button>
        </span>
      </div>
      </div>
      <CreateLeaving leaving={leaving} />
      <Dialog open={discarding} title={t('work.draft.discard.title')} onClose={() => setDiscarding(false)} closeWithBack={false}>
        <p>{t('work.draft.discard.body')}</p>
        <div className="dialog-actions">
          <Button type="button" variant="secondary" data-autofocus onClick={() => setDiscarding(false)}>{t('work.draft.keep')}</Button>
          <Button type="button" variant="danger" onClick={discard}>{t('work.draft.discard.confirm')}</Button>
        </div>
      </Dialog>
    </form>
  )
}

/** The question asked before a close that would lose something: attached files, or text when the browser cannot keep a draft. */
