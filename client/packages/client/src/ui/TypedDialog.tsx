import { useEffect, useRef, useState, type ComponentProps, type SyntheticEvent } from 'react'
import { Button, Dialog } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'
import { ShortLeaveGuard } from '../modules/markdown-editor/ShortLeaveGuard'

/** The boxes a person writes in. Choices (checkboxes, lists, searches, passwords, files) are not typed work. */
const WRITTEN = 'textarea, [contenteditable="true"], input:not([type]), input[type="text"], input[type="email"], input[type="url"], input[type="number"], input[type="tel"], input[type="date"], input[type="time"], input[type="datetime-local"]'
const textOf = (box: HTMLElement) => (box instanceof HTMLInputElement || box instanceof HTMLTextAreaElement ? box.value : (box.textContent ?? ''))

/**
 * A dialog with boxes to write in: closing it (×, Esc, a press outside, the phone's Back) or leaving the page while one of
 * them differs from what it held when the person came to it asks the existing leave question first (PFI-258). A button of
 * the form that closes it itself is the person's own choice and asks nothing.
 */
export function TypedDialog({ onClose, guard = true, ...props }: ComponentProps<typeof Dialog> & { guard?: boolean }) {
  const { t } = useI18n()
  const [asking, setAsking] = useState(false)
  // For the question a navigation asks, which has to know before it happens.
  const [dirty, setDirty] = useState(false)
  // What each box held when the person first came to it, and the inputs they then wrote in.
  const before = useRef(new Map<HTMLElement, string>())
  const written = useRef(new Set<HTMLElement>())
  // The form was sent: what is in the boxes is on its way, until the person writes again.
  const sent = useRef(false)
  const forget = () => {
    sent.current = false
    before.current.clear()
    written.current.clear()
    setAsking(false)
    setDirty(false)
  }
  // A dialog its owner closed (a save that worked) starts clean the next time.
  useEffect(() => { if (!props.open) forget() }, [props.open])
  const changed = () =>
    guard && [...before.current].some(([box, was]) => box.isConnected && textOf(box) !== was && (box.isContentEditable || box.getAttribute('contenteditable') === 'true' || written.current.has(box)))
  const boxOf = (event: SyntheticEvent) => {
    const box = event.target instanceof Element ? event.target.closest<HTMLElement>(WRITTEN) : null
    // A box that only looks something up (`data-lookup`) holds nothing to lose.
    return box?.hasAttribute('data-lookup') ? null : box
  }
  const come = (event: SyntheticEvent) => {
    const box = boxOf(event)
    if (box && !before.current.has(box)) before.current.set(box, textOf(box))
  }
  const wrote = (event: SyntheticEvent) => {
    const box = boxOf(event)
    if (!box) return
    if (!before.current.has(box)) before.current.set(box, '')
    written.current.add(box)
    sent.current = false
    setDirty(changed())
  }
  const close = () => {
    forget()
    onClose()
  }
  return (
    <>
      <Dialog
        {...props}
        onClose={() => (!guard ? onClose() : changed() ? setAsking(true) : close())}
        bodyProps={{
          onFocus: come,
          onKeyDownCapture: come,
          onInput: wrote,
          onChange: wrote,
          // The rich editor writes without input events of its own. Not after a send: Enter's key-up follows the submit.
          onKeyUp: () => setDirty(!sent.current && changed()),
          // What is sent is no longer only here; if the send fails, the next change or × sees it again.
          onSubmitCapture: () => {
            sent.current = true
            setDirty(false)
          },
        }}
      />
      {props.open && dirty ? <ShortLeaveGuard active /> : null}
      {asking ? (
        <Dialog open title={t('mdEditor.shortLeaveTitle')} onClose={() => setAsking(false)} closeWithBack={false}>
          <p>{t('mdEditor.shortLeaveBody')}</p>
          <div className="dialog-actions">
            <Button variant="ghost" data-autofocus onClick={() => setAsking(false)}>{t('mdEditor.shortLeaveKeep')}</Button>
            <Button variant="danger" onClick={close}>{t('mdEditor.shortLeaveDiscard')}</Button>
          </div>
        </Dialog>
      ) : null}
    </>
  )
}
