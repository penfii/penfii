import { useEffect, useRef, useState, type MutableRefObject } from 'react'
import { useNavigate } from 'react-router'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import { formSignature, type Form } from './createFormModel'
import { CREATE_PANEL, setDocSourceParams, type CreateContext } from './panelParam'

/** Every way out of the create form: the question before something is lost, and the notice with the way back to a kept draft. */
export function useCreateLeave({ draftKey, context, projectId, form, save, changed, storageFailed, attachments, busy, onCancel }: {
  draftKey: string | null
  context: CreateContext
  projectId: string
  form: {
    latest: MutableRefObject<{ form: Form; attachments: number }>
    baseline: MutableRefObject<Form>
    finished: MutableRefObject<boolean>
    bypass: MutableRefObject<boolean>
  }
  /** Writes the draft now; false when storage refused it. */
  save: () => boolean
  changed: boolean
  storageFailed: boolean
  attachments: number
  busy: boolean
  onCancel: () => void
}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { latest, baseline, finished, bypass } = form
  const [confirm, setConfirm] = useState<'files' | 'noStorage' | null>(null)
  const saveRef = useRef(save)
  saveRef.current = save
  // Whatever closes the form (a link, the browser's or the phone's Back, a reload), the last edit is kept, and a panel that goes away
  // without `leave` still says so. The notice waits a moment: React's development check unmounts and mounts once on purpose.
  const mounted = useRef(false)
  const announceRef = useRef<(stored: boolean) => void>(() => undefined)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const stored = saveRef.current()
      setTimeout(() => {
        if (!mounted.current) announceRef.current(stored)
      })
    }
  }, [])
  // Leaving the page with files attached asks the browser's own question: the files would be deleted.
  useEffect(() => {
    if (attachments === 0) return
    const ask = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [attachments])

  /** Says the draft was kept (when there was one and storage took it), with a way back to it. Once per form. */
  function announceKept(stored: boolean) {
    if (finished.current || !draftKey) return
    finished.current = true
    const { form: current, attachments: files } = latest.current
    if (!stored || formSignature(current, files) === formSignature(baseline.current, 0)) return
    notify({ message: files > 0 ? t('work.draft.keptNoFiles') : t('work.draft.kept'), action: { label: t('work.draft.reopen'), run: reopen } })
  }
  announceRef.current = announceKept

  /** Opens this same form again (the "Reopen" action of the notice shown after closing). */
  function reopen() {
    const next = new URLSearchParams(window.location.search)
    next.set('panel', CREATE_PANEL)
    next.set('newProject', projectId)
    if (context.parentId) next.set('newParent', context.parentId)
    if (context.kind) next.set('newKind', context.kind)
    if (context.channelId) next.set('newChannel', context.channelId)
    if (context.assigneeId) next.set('newAssignee', context.assigneeId)
    if (context.source) {
      next.set('newFromConv', context.source.conversationId)
      next.set('newFromMsg', context.source.messageId)
      next.set('newFromRoot', context.source.threadRootId)
    }
    if (context.docSource) setDocSourceParams(next, context.docSource)
    void navigate(`${window.location.pathname}?${next.toString()}`)
  }

  /** Closes the panel for good: the draft is kept and, when there was something to keep, the person is told how to get it back. */
  function leave(throughBlocker?: () => void) {
    bypass.current = true
    announceKept(save())
    if (throughBlocker) throughBlocker()
    else onCancel()
  }

  function requestClose() {
    if (busy) return
    if (attachments > 0) setConfirm('files')
    else if (changed && storageFailed) setConfirm('noStorage')
    else leave()
  }

  return {
    requestClose,
    leave,
    confirm,
    stay: () => setConfirm(null),
    close: () => { setConfirm(null); leave() },
    /** Whether a navigation would lose something, and what. */
    hold: { active: !busy && (attachments > 0 || (changed && storageFailed)), kind: attachments > 0 ? 'files' as const : 'noStorage' as const, bypass, count: attachments },
  }
}

export type CreateLeavingState = ReturnType<typeof useCreateLeave>
