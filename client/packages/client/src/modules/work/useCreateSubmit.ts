import { useRef, useState, type RefObject } from 'react'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import type { Ticket } from '@penfii/contracts'
import { api } from '../../api'
import { useI18n } from '../../i18n/I18nProvider'
import { shortLength } from '../../ui/shortCount'
import { TICKET_TITLE_MAX } from '../../ui/fieldLimits'
import type { Form, FormFacts } from './createFormModel'
import type { useDocDerived } from './DocSourceBar'
import { forgetDocSource } from './fromDoc'
import type { CreateContext } from './panelParam'
import { normalizeEstimateText } from './planValues'
import { noAnswer } from '../../ui/lostAnswer'

/** The create request: one at a time, with a key a retry reuses, and what is said when it is refused. */
export function useCreateSubmit({ projectId, context, form, facts, ready, title, files, docDerived, setBusy, onStart, onMade }: {
  projectId: string
  context: CreateContext
  form: Form
  facts: FormFacts
  /** Whether the form may be sent as it stands. */
  ready: boolean
  title: { ref: RefObject<HTMLInputElement | null>; tried: () => void }
  files: { ids: () => string[]; settle: () => void }
  docDerived: ReturnType<typeof useDocDerived>
  setBusy: (busy: boolean) => void
  onStart: () => void
  onMade: (ticket: Ticket) => void
}) {
  const { t } = useI18n()
  const submitting = useRef(false)
  const keyRef = useRef<{ signature: string; key: string } | null>(null)
  const [error, setError] = useState('')
  const { initialState, estimateWanted } = facts

  async function submit() {
    title.tried()
    // A title over the server's limit stays as typed; the person is taken to it (PFI-139).
    if (shortLength(form.title) > TICKET_TITLE_MAX) {
      title.ref.current?.focus()
      return
    }
    if (!ready || !initialState || submitting.current) return
    submitting.current = true
    const fileIds = files.ids()
    const body = {
      title: form.title.trim(),
      descriptionMd: form.descriptionMd,
      hierarchyKind: form.kind,
      parentId: form.parentId,
      channelId: form.kind === 'EPIC' ? null : form.channelId,
      statusId: initialState.id,
      assigneeId: form.assigneeId,
      requesterId: form.requesterId ?? undefined,
      priority: form.priority,
      dueOn: form.dueOn,
      labelIds: form.labelIds,
      typeId: form.typeId,
      estimate: estimateWanted && form.estimate.trim() !== '' ? { value: normalizeEstimateText(form.estimate) } : undefined,
      // The files are created with the Ticket, in the same request.
      fileIds: fileIds.length > 0 ? fileIds : undefined,
      // Made from a chat message: every Ticket of this form (Create another included) remembers it.
      originMessageId: context.source?.messageId,
      // Made from a Doc: told to the server only while the form holds text from it, which the server then checks again.
      derivedFrom: docDerived.derivedFrom,
    }
    // A retry of the same form reuses its key, so a lost response cannot create twice.
    const signature = JSON.stringify(body)
    if (keyRef.current?.signature !== signature) keyRef.current = { signature, key: newIdempotencyKey() }
    setBusy(true)
    setError('')
    onStart()
    try {
      const ticket = await api.createTicket(projectId, body, keyRef.current.key)
      keyRef.current = null
      if (context.docSource) forgetDocSource(context.docSource.selKey)
      files.settle()
      onMade(ticket)
    } catch (failure) {
      // The server's own message (English, technical) is not shown; what was typed stays and the draft keeps it.
      if (isApiError(failure) && failure.code === 'audience_wider') {
        docDerived.refuse('wider')
        setError(t('work.create.fromDoc.refused'))
      } else if (isApiError(failure) && (failure.status === 400 || failure.code === 'reference_forbidden') && body.derivedFrom) {
        // The Doc can no longer be read: its link is refused as a reference, or the source as unreadable.
        docDerived.refuse('gone')
        setError(t('work.create.fromDoc.refused'))
      } else setError(t(noAnswer(failure) ? 'lost.again' : 'work.create.error'))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return { submit, error }
}
