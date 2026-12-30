import { useEffect, useId, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import type { ChildCandidate, Ticket } from '@penfii/contracts'
import { api } from '../../api'
import { Sheet } from '../../design/Sheet'
import { Button } from '../../design/ui'
import { notify } from '../../design/notices'
import { useIsMobile } from '../../design/useIsMobile'
import { useI18n } from '../../i18n/I18nProvider'
import { koreanParticle } from '../../i18n/koreanParticle'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { refreshTicketChanges } from './refresh'
import { errorCode } from './ticketModel'
import { noAnswer } from '../../ui/lostAnswer'

const SEARCH_DELAY_MS = 200

/** A Ticket named in a sentence: its key and its title, so two Tickets with similar keys are not confused (PFI-178). */
const named = (ticket: { key: string; title: string }) => `${ticket.key} “${ticket.title}”`
/** The sentence's values for a Ticket that is moved or added: the name, and the Korean particles that follow it and the Ticket it goes to. */
const particlesOf = (moved: { title: string }, destination?: { title: string }) => ({ object: koreanParticle(moved.title, 'object'), direction: koreanParticle(destination?.title ?? '', 'direction') })

/** Why an add was refused, as the sentence the picker shows next to the list. */
function addErrorKey(cause: unknown): { key: MessageKey; gone: boolean } {
  const code = errorCode(cause)
  if (code === 'forbidden' || code === 'not_found' || code === 'parent_archived') return { key: 'work.children.existing.unavailable', gone: true }
  if (code === 'validation') return { key: 'work.children.existing.invalid', gone: true }
  return { key: noAnswer(cause) ? 'lost.done' : 'work.children.existing.error', gone: false }
}

/**
 * "기존 작업 추가": pick a Ticket that already exists and make it a child of this Epic or Task (PFI-168). The candidates
 * come from the server, which applies the same rules as the parent change itself; adding is that ordinary parent change.
 */
export function AddExistingChild({
  parent,
  parentDone,
  onAdded,
}: {
  parent: Ticket
  /** The parent is in a finished state: an open child would be added to a finished parent. */
  parentDone: boolean
  /** The child that was added, once the server has it; the list shows it highlighted. */
  onAdded: (childId: string) => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const mobile = useIsMobile()
  const kind = parent.hierarchyKind === 'EPIC' ? 'EPIC' : 'TASK'
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState<ChildCandidate | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set())
  const opener = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const listId = useId()

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(text.trim()), SEARCH_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [text])

  const found = useQuery({ ...queries.childCandidates(parent.id, query), enabled: open })
  const items = (found.data?.items ?? []).filter((item) => !removed.has(item.id))

  function close() {
    setOpen(false)
    setText('')
    setQuery('')
    setChosen(null)
    setError(null)
    setRemoved(new Set())
    opener.current?.focus()
  }

  /** The candidates are read again: what was offered may be gone or may now be in another place. */
  const reread = () => queryClient.invalidateQueries({ queryKey: queryKeys.childCandidates(parent.id, query) })

  function pick(candidate: ChildCandidate) {
    setError(null)
    const finished = candidate.statusCategory === 'DONE' || candidate.statusCategory === 'CANCELED'
    // A Ticket under no other parent is added at once; anything that changes something else is confirmed first.
    if (!candidate.currentParent && !candidate.sprintChange && !(parentDone && !finished)) void add(candidate)
    else setChosen(candidate)
  }

  async function add(candidate: ChildCandidate, retried = false): Promise<void> {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      // The write needs the Ticket's revision, so the Ticket is read first. A parent that changed since the list was
      // read asks again; an unchanged one is retried once when only the revision moved.
      const fresh = await api.getTicket(candidate.id)
      if (fresh.parentId !== (candidate.currentParent?.id ?? null)) {
        await reread()
        setChosen(null)
        setError('work.children.existing.parentChanged')
        return
      }
      try {
        await api.updateTicket(candidate.id, { expectedRevision: fresh.revisionNo, parentId: parent.id }, newIdempotencyKey())
      } catch (cause) {
        if (errorCode(cause) === 'version_conflict' && !retried) {
          setBusy(false)
          return add(candidate, true)
        }
        throw cause
      }
      // One read of each query for the Tickets that changed (the child, its new parent and the parent it left): two calls would
      // each read the Board again and the second would cancel the first.
      await refreshTicketChanges(queryClient, parent.projectId, [{ ticketId: candidate.id }, { ticketId: parent.id }, ...(candidate.currentParent ? [{ ticketId: candidate.currentParent.id }] : [])])
      notify({ kind: 'success', message: t(`work.children.existing.added.${kind}`, { moved: named(candidate), ...particlesOf(candidate) }) })
      onAdded(candidate.id)
      close()
    } catch (cause) {
      const { key, gone } = addErrorKey(cause)
      setError(key)
      if (gone) {
        setRemoved((current) => new Set(current).add(candidate.id))
        setChosen(null)
      }
    } finally {
      setBusy(false)
    }
  }

  const finishedChoice = chosen ? chosen.statusCategory === 'DONE' || chosen.statusCategory === 'CANCELED' : false
  const body = (
    <div className="add-existing" onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close() } }}>
      {chosen ? (
        <div className="add-existing-confirm" role="group" aria-label={t('work.children.existing.confirm')}>
          {chosen.currentParent ? (
            <p>{t('work.children.existing.move', { moved: named(chosen), from: named(chosen.currentParent), to: named(parent), ...particlesOf(chosen, parent) })}</p>
          ) : (
            <p>{t(`work.children.existing.addTo.${kind}`, { moved: named(chosen), ...particlesOf(chosen) })}</p>
          )}
          {chosen.sprintChange ? (
            <p>{t('work.children.existing.sprint', { from: chosen.sprintChange.from ?? t('work.children.existing.noSprint'), to: chosen.sprintChange.to ?? t('work.children.existing.noSprint') })}</p>
          ) : null}
          {parentDone && !finishedChoice ? <p role="note">{t('work.children.existing.parentDone')}</p> : null}
          <div className="add-existing-actions">
            <Button type="button" variant="secondary" disabled={busy} onClick={() => setChosen(null)}>{t('work.children.existing.back')}</Button>
            <Button type="button" disabled={busy} onClick={() => void add(chosen)}>{t('work.children.existing.confirm')}</Button>
          </div>
        </div>
      ) : (
        <>
          <input
            ref={input}
            type="search"
            className="add-existing-input"
            value={text}
            placeholder={t('work.children.existing.search')}
            aria-label={t('work.children.existing.search')}
            aria-controls={listId}
            autoFocus
            onChange={(event) => setText(event.target.value)}
          />
          {found.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
          {found.isError ? (
            <p className="hint" role="alert">
              {t('work.children.existing.searchError')}{' '}
              <button type="button" className="more-button" onClick={() => void found.refetch()}>{t('work.children.existing.retry')}</button>
            </p>
          ) : null}
          {found.isSuccess && items.length === 0 ? <p className="hint">{t(query ? 'work.children.existing.noMatch' : `work.children.existing.none.${kind}`)}</p> : null}
          <ul id={listId} className="add-existing-list" aria-label={t('work.children.existing.candidates')}>
            {items.map((item) => (
              <li key={item.id}>
                <button type="button" className="add-existing-row" disabled={busy} onClick={() => pick(item)}>
                  <small className="ticket-key">{item.key}</small>
                  <span className="add-existing-title">{item.title}</span>
                  {item.statusCategory === 'DONE' || item.statusCategory === 'CANCELED' ? <span className="state-chip">{item.statusName}</span> : null}
                  {item.currentParent ? <small className="add-existing-parent">{t('work.children.existing.current', { key: item.currentParent.key })}</small> : null}
                </button>
              </li>
            ))}
          </ul>
          {found.data?.hasMore ? <p className="hint">{t('work.children.existing.more')}</p> : null}
        </>
      )}
      {error ? <p className="board-error" role="alert">{t(error)}</p> : null}
    </div>
  )

  return (
    <>
      <button ref={opener} type="button" className="btn btn-secondary child-add-button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        {t(`work.children.addExisting.${kind}`)}
      </button>
      {open ? (
        mobile ? (
          <Sheet open title={t(`work.children.addExisting.${kind}`)} onClose={close}>{body}</Sheet>
        ) : (
          <div className="add-existing-popover" role="dialog" aria-label={t(`work.children.addExisting.${kind}`)}>
            {/* The way out is in the header, where the dialog starts, not under a list that can be long (PFI-178). */}
            <div className="add-existing-head">
              <strong>{t(`work.children.addExisting.${kind}`)}</strong>
              <Button type="button" variant="secondary" onClick={close}>{t('close')}</Button>
            </div>
            {body}
          </div>
        )
      ) : null}
    </>
  )
}
