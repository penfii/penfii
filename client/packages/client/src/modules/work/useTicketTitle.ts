import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { Ticket } from '@penfii/contracts'
import { keptEditBase, type KeptEdit } from '../../app/keptEdit'
import { useUnsent } from '../../app/unsent'
import { useKeptField } from '../markdown-editor/useKeptField'
import { useSession } from '../identity/useSession'

/**
 * The title field of an open Ticket: what is typed over the saved title, the revision that typing started from, and the
 * text kept of it in this browser until it is saved or discarded (UI-4 P-2).
 */
export function useTicketTitle(ticket: Ticket, panel: RefObject<HTMLDivElement | null>, failure: unknown) {
  const [draft, setDraft] = useState(ticket.title)
  const [saveFailed, setSaveFailed] = useState(false)
  // Any other save (or a retry) starts by clearing the failure, which also ends the title's own failure note.
  useEffect(() => { if (!failure) setSaveFailed(false) }, [failure])
  const lastTitle = useRef(ticket.title)
  // The ticket as it was when the title field last matched it: a title typed over another person's change is saved against
  // this revision, so the answer is the conflict (both titles shown) and not a silent replacement of their title.
  const base = useRef({ title: ticket.title, revisionNo: ticket.revisionNo })

  useUnsent(`ticket:${ticket.id}`, 'title', draft !== ticket.title ? draft : null)

  const kept = useKeptField(keptEditBase(useSession().data?.id, 'ticket-title', ticket.id))
  // While an edit is offered the field is held, as "Edit description" is: choosing it goes to the offer.
  const [offered, setOffered] = useState(false)
  // Continue puts the focus in the field in the same drawing: a frame later it could land after the person had left again.
  const [resumed, setResumed] = useState(0)
  useLayoutEffect(() => {
    if (resumed > 0) panel.current?.querySelector<HTMLTextAreaElement>('.ticket-title-input')?.focus()
  }, [resumed, panel])
  const edit = (value: string) => {
    setDraft(value)
    if (value === ticket.title) kept.discard()
    else kept.keep({ text: value, initial: base.current.title, version: base.current.revisionNo })
  }
  // Saved by whatever route (the field, "apply on the latest"): it is not offered again.
  useEffect(() => {
    if (kept.read()?.text.trim() === ticket.title) kept.discard()
  }, [kept, ticket.title])

  // A title changed elsewhere replaces the field only while it has no edit of its own. The title it is compared with is
  // read here: React may run the updater only at the next render (when the panel already has another update waiting,
  // such as the comment count of the same re-read), and by then the ref holds the new title (MU-1).
  useEffect(() => {
    const previous = lastTitle.current
    const next = ticket.title
    lastTitle.current = next
    setDraft((current) => (current === previous ? next : current))
  }, [ticket.title])
  // While the field shows the saved title (nothing typed over it) the base moves with the ticket.
  useEffect(() => {
    if (draft === ticket.title) base.current = { title: ticket.title, revisionNo: ticket.revisionNo }
  }, [draft, ticket.title, ticket.revisionNo])

  return {
    draft,
    edit,
    saveFailed,
    setSaveFailed,
    kept,
    held: offered && draft === ticket.title,
    setOffered,
    /** The revision a save names: only where the title was typed over another one than the saved. */
    sendRevision: () => (base.current.title !== ticket.title ? base.current.revisionNo : undefined),
    /** Someone else saved a title under the typed one. */
    changedElsewhere: draft !== base.current.title && draft !== ticket.title && base.current.title !== ticket.title,
    /** What was typed since goes on from the title just applied, not from the one that was refused. */
    applied: (title: string) => {
      kept.settle(title)
      base.current = { ...base.current, title }
    },
    resume: (edit: KeptEdit) => {
      base.current = { title: edit.initial, revisionNo: edit.version }
      setDraft(edit.text)
      setResumed((count) => count + 1)
    },
  }
}
