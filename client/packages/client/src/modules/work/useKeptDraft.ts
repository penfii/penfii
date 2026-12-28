import { useEffect, useState, type MutableRefObject } from 'react'
import { api } from '../../api'
import { formFromDraft, type Form } from './createFormModel'
import { findOtherTicketDraft, readTicketDraft, restorable, writeTicketDraft, type OtherTicketDraft } from './ticketDraft'

/** What the create form opens with: this tab's kept draft, or an offer of another tab's, and the form's values from there. */
export function useKeptDraft({ draftKey, baseline, validNow }: { draftKey: string | null; baseline: MutableRefObject<Form>; validNow: () => Parameters<typeof restorable>[1] }) {
  // This tab's own kept draft of this person and place (a reload of the tab keeps it), read once when the form opens.
  const [restored, setRestored] = useState(() => {
    const kept = draftKey ? readTicketDraft(draftKey) : null
    return kept ? restorable(kept, validNow()) : null
  })
  // A tab without a draft of its own is offered the newest one a closed tab left (PR-M6): it starts empty, and takes the
  // other draft only when asked, so nothing is put over what is typed here and nothing is lost.
  const [offered, setOffered] = useState<OtherTicketDraft | null>(null)
  useEffect(() => {
    if (!draftKey || restored) return
    let live = true
    void findOtherTicketDraft(draftKey).then((found) => { if (live) setOffered(found) })
    return () => { live = false }
    // Once, when the form opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey])
  const [form, setForm] = useState<Form>(() => (restored ? formFromDraft(restored.draft) : baseline.current))
  const legacy = restored?.draft.legacy
  const [conversionFailed, setConversionFailed] = useState(false)
  const [conversionAttempt, setConversionAttempt] = useState(0)
  useEffect(() => {
    if (!legacy || !draftKey || !restored) return
    const controller = new AbortController()
    setConversionFailed(false)
    // StrictMode discards its first effect before the request needs to be sent.
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void api.convertMarkdown(legacy.from, legacy.value, 'conversation', controller.signal).then(({ markdown }) => {
        if (controller.signal.aborted) return
        const converted = { ...restored.draft, legacy: undefined, descriptionMd: markdown }
        writeTicketDraft(draftKey, converted)
        setRestored({ ...restored, draft: converted })
        setForm((current) => ({ ...current, descriptionMd: markdown }))
      }).catch(() => {
        if (!controller.signal.aborted) setConversionFailed(true)
      })
    })
    return () => controller.abort()
  }, [conversionAttempt, draftKey, legacy, restored])
  return { restored, setRestored, offered, setOffered, form, setForm, legacy, conversionFailed, retryConversion: () => setConversionAttempt((attempt) => attempt + 1) }
}

export type KeptDraft = ReturnType<typeof useKeptDraft>
