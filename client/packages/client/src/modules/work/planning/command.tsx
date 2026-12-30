import { useEffect, useRef, useState } from 'react'
import { sessionIsOver } from '../../../app/userBoundary'
import { notify } from '../../../design/notices'
import { useI18n } from '../../../i18n/I18nProvider'
import { isAccessRefusal } from '../../../ui/accessRefusal'
import { lifecycleMessage, markWorded } from '../../../ui/errorText'
import { noAnswer } from '../../../ui/lostAnswer'
import { errorCode } from '../ticketModel'

/** Sends a command of the plan and reads the plan again after it, also when it failed. Throws what the command threw. */
export type Command = (action: () => Promise<unknown>) => Promise<void>

type Translate = ReturnType<typeof useI18n>['t']

/** `lost`: the words when no answer came. A dialog that keeps its key can promise that pressing again is safe. */
export function failureText(t: Translate, cause: unknown, lost: 'planning.error.generic' | 'planning.error.lost' | 'planning.error.lostLeft' = 'planning.error.generic'): string {
  const code = errorCode(cause)
  if (code === 'version_conflict') return t('planning.error.conflict')
  if (code === 'invalid_sprint_state') return t('planning.error.state')
  const lifecycle = lifecycleMessage(cause)
  if (lifecycle) {
    markWorded(cause)
    return lifecycle
  }
  if (isAccessRefusal(cause)) return t('planning.error.refused')
  return t(noAnswer(cause) ? lost : 'planning.error.generic')
}

/**
 * The command of a dialog of the plan: one press is one request, and its failure stands in the dialog that asked, until the
 * person presses again or closes. `lost` says that an answer was once lost: what was asked may have been done. The dialog can
 * be left at any time; a failure that comes after that is a notice, and `close` then closes nothing (another dialog may be open).
 */
export function useDialogCommand(command: Command, title: string, onDone: () => void) {
  const { t } = useI18n()
  const sending = useRef(false)
  const shown = useRef(true)
  const pressed = useRef<Element | null>(null)
  const [busy, setBusy] = useState(false)
  const [lost, setLost] = useState(false)
  const [failed, setFailed] = useState<{ cause: unknown } | null>(null)
  useEffect(() => {
    shown.current = true
    return () => { shown.current = false }
  }, [])
  // What is off while the request runs loses the focus; it goes back there when the dialog can be used again.
  useEffect(() => {
    if (busy) return
    const from = pressed.current
    pressed.current = null
    if (from instanceof HTMLElement && document.activeElement === document.body) from.focus()
  }, [busy])
  /** True when it is done; the dialog then stays busy until its owner takes it away. */
  async function send(action: () => Promise<unknown>): Promise<boolean> {
    if (sending.current) return false
    sending.current = true
    pressed.current = document.activeElement
    setBusy(true)
    setFailed(null)
    try {
      await command(action)
      return true
    } catch (cause) {
      if (!shown.current) {
        if (!sessionIsOver()) notify({ kind: 'error', message: `${title}: ${failureText(t, cause, 'planning.error.lostLeft')}` })
        return false
      }
      setFailed({ cause })
      if (noAnswer(cause)) setLost(true)
      sending.current = false
      setBusy(false)
      return false
    }
  }
  return {
    send,
    close: () => { if (shown.current) onDone() },
    busy,
    lost: lost && !busy,
    failure: failed ? failureText(t, failed.cause, 'planning.error.lost') : null,
    /** The last press got no answer. */
    unknown: failed !== null && noAnswer(failed.cause),
    /** The person may not do it: nothing to press again. */
    refused: failed !== null && isAccessRefusal(failed.cause),
  }
}

/** After a lost answer the plan shows that the command was carried out: said, and the dialog closes by itself. `sticky`: it was
 * perhaps not done as the screen shows it now, which must not be missed. */
export function useDoneAfterAll(done: boolean, message: string, onDone: () => void, sticky = false) {
  useEffect(() => {
    if (!done) return
    notify({ message, sticky })
    onDone()
  }, [done, message, onDone, sticky])
}

/**
 * What a create form sent, and what of it is in the plan now: an item that was not there before, made from what was sent. The
 * form may hold something else by then; that is another request, which would make another item.
 */
export function useSentItem<T extends { id: string; name: string }, B extends { name: string }>(items: readonly T[], body: B, same: (item: T, body: B) => boolean) {
  const [sent, setSent] = useState<ReadonlyArray<{ signature: string; body: B; known: string[] }>>([])
  const signature = JSON.stringify(body)
  const isMade = (entry: (typeof sent)[number]) => items.some((item) => !entry.known.includes(item.id) && same(item, entry.body))
  return {
    note: () => setSent((was) => (was.some((entry) => entry.signature === signature) ? was : [...was, { signature, body, known: items.map((item) => item.id) }])),
    /** The form holds what was sent. */
    unchanged: sent.some((entry) => entry.signature === signature),
    made: sent.some((entry) => entry.signature === signature && isMade(entry)),
    /** The names of what was made, or may have been made, from what the form no longer holds. */
    madeBefore: sent.find((entry) => entry.signature !== signature && isMade(entry))?.body.name,
    sentBefore: sent.findLast((entry) => entry.signature !== signature)?.body.name,
  }
}

/** What a create dialog says of its last press. That pressing again is safe is said only of what was sent. */
export function createFailure(t: Translate, { lost, unknown, failure }: { lost: boolean; unknown: boolean; failure: string | null }, sent: { unchanged: boolean; madeBefore: string | undefined; sentBefore: string | undefined }): string | null {
  if (sent.unchanged || !lost) return failure
  if (sent.madeBefore !== undefined) return t('planning.error.madeBefore', { name: sent.madeBefore })
  return unknown && sent.sentBefore !== undefined ? t('planning.error.maybeMade', { name: sent.sentBefore }) : failure
}

/**
 * Why the button did not work, or cannot be pressed. It belongs into the `dialog-actions` row, before the buttons: a phone pins
 * that row, and a text above it would lie behind it.
 */
export function DialogFailure({ text }: { text: string | null }) {
  return text === null ? null : <p className="form-error" role="alert">{text}</p>
}
