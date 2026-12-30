import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type FormEvent, type MouseEvent, type PointerEvent } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { ShortCount } from '../../ui/ShortCountLine'
import { TICKET_TITLE_MAX as TITLE_MAX } from '../../ui/fieldLimits'
import { shortLength, shortState } from '../../ui/shortCount'

/** Line height of the title at the default text size (20px text on 28px lines), and how many lines it shows before it scrolls inside. The line height in use is read from the field, so it follows the reader's text size. */
const LINE = 28
const MAX_LINES = 6

/** A title is one line of text: line breaks typed or pasted become spaces. */
export function singleLineTitle(value: string): string {
  return value.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ')
}

/**
 * Lines the editable title shows before it scrolls inside: {@link MAX_LINES}, fewer when the visible height is short (a
 * phone with its keyboard up, a landscape tablet), never under two. A display limit only: the title may hold 300 characters.
 */
export function titleVisibleLines(visibleHeight: number, line = LINE): number {
  return Math.max(2, Math.min(MAX_LINES, Math.floor((visibleHeight * 0.3) / line)))
}

/** Keeps the pointer press on a control of the title from taking focus away from the field before its click runs. */
function keepFocus(event: PointerEvent | MouseEvent) {
  event.preventDefault()
}

/**
 * A ticket's title. Editable, it is a text area that grows with the title up to six lines (fewer on a short screen) and
 * scrolls inside after that, so the whole title can always be read and edited. It stays one logical line: Enter saves and
 * line breaks are never inserted. Saving happens on Enter, on Save, and when focus leaves the title's area; moving focus
 * between the field and its own Save / Cancel buttons is not leaving it. Cancel and Escape restore the saved title and send
 * nothing. A save that is already on its way is not sent again (Enter followed by the blur it causes is one save), and
 * while it runs the field cannot change. Read-only, the title shows six lines and a control to show the rest.
 */
export function TicketTitle({
  title,
  canEdit,
  draft,
  onDraft,
  onSave,
  failed,
  lost = false,
  onDismissFailure,
  offered = false,
  onChooseOffer,
  inConflict = false,
}: {
  /** The saved title. */
  title: string
  canEdit: boolean
  draft: string
  onDraft: (value: string) => void
  /** Sends the title; resolves to false when it was not saved (a failure or a conflict the panel shows). */
  onSave: (value: string) => Promise<boolean>
  /** The last save of the panel failed (not a conflict): the title's own retry and cancel are offered. */
  failed: boolean
  /** That save got no answer, so nobody knows whether it was done. */
  lost?: boolean
  onDismissFailure: () => void
  /** A kept edit of the title is offered: the field is not typeable, and choosing it goes to the offer (UI-4 P-2). */
  offered?: boolean
  onChooseOffer?: () => void
  /** A save of the title was refused and the choice is on screen: leaving the field sends nothing, its buttons decide. */
  inConflict?: boolean
}) {
  const { t } = useI18n()
  const area = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const pending = useRef<string | null>(null)
  const skipCommit = useRef(false)
  /** The title the last commit sent: leaving the field does not send it again, only Enter, the buttons or typing do. */
  const sent = useRef<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState(false)
  const [titleFailed, setTitleFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  const reading = useRef<HTMLHeadingElement>(null)
  /** A pointer is down and its click has not run yet. */
  const held = useRef(false)
  /** Focus left during that press: the line under the title folds when the press is over. */
  const folding = useRef(false)

  // The line under the title must not leave while something below it is being pressed, or the press lands elsewhere (PFI-242). A press is
  // over after its click: a touch moves focus only after pointerup. Without a click: a cancelled pointer, a mouse released elsewhere, and
  // at the latest the next press or key.
  useEffect(() => {
    if (!editing) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const release = () => {
      clearTimeout(timer)
      held.current = false
      if (folding.current) {
        folding.current = false
        setEditing(false)
      }
    }
    const afterClick = () => {
      clearTimeout(timer)
      timer = setTimeout(release, 0)
    }
    const down = () => {
      release()
      held.current = true
    }
    const up = (event: globalThis.PointerEvent) => {
      if (event.pointerType === 'mouse') afterClick()
    }
    const listeners = [['pointerdown', down], ['pointerup', up], ['click', afterClick], ['pointercancel', release], ['keydown', release]] as const
    for (const [type, listener] of listeners) document.addEventListener(type, listener as EventListener, true)
    return () => {
      clearTimeout(timer)
      held.current = false
      for (const [type, listener] of listeners) document.removeEventListener(type, listener as EventListener, true)
    }
  }, [editing])

  // Grows with the text up to the visible line limit, then scrolls inside (the caret stays in view as the browser scrolls it).
  useLayoutEffect(() => {
    const element = field.current
    if (!element) return
    const fit = () => {
      const visible = window.visualViewport?.height ?? window.innerHeight
      const style = getComputedStyle(element)
      const line = parseFloat(style.lineHeight) || LINE
      const top = parseFloat(style.paddingTop) || 0
      const max = titleVisibleLines(visible, line) * line
      element.style.height = 'auto'
      const natural = element.scrollHeight
      const more = !expanded && natural - top - (parseFloat(style.paddingBottom) || 0) > max + 1
      // Cut after a whole line: with the lower padding kept, the top of the next line would show in it.
      element.style.height = `${String((more ? max + top : natural) + (element.offsetHeight - element.clientHeight))}px`
      element.style.overflowY = more ? 'auto' : 'hidden'
      setClipped(more)
    }
    fit()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => fit())
    observer?.observe(element.parentElement ?? element)
    window.visualViewport?.addEventListener('resize', fit)
    window.addEventListener('resize', fit)
    return () => {
      observer?.disconnect()
      window.visualViewport?.removeEventListener('resize', fit)
      window.removeEventListener('resize', fit)
    }
  }, [draft, canEdit, expanded])

  // Left, a cut title shows its beginning again.
  useEffect(() => {
    if (!editing && field.current) field.current.scrollTop = 0
  }, [editing])

  // A read-only title longer than six lines offers the rest behind a button.
  useLayoutEffect(() => {
    const element = reading.current
    if (!element || expanded) return
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(element)
    return () => observer?.disconnect()
  }, [title, expanded, canEdit])

  function commit(leaving = false) {
    if (!canEdit) return
    const value = draft.trim()
    // Over the limit nothing is sent and the saved title stays; the count under the field says by how much (PFI-139).
    if (shortLength(value) > TITLE_MAX) return
    if (!value) {
      onDraft(title)
      return
    }
    if (value === title || pending.current === value || (leaving && sent.current === value)) return
    pending.current = value
    sent.current = value
    setSaving(true)
    setTitleFailed(false)
    void onSave(value).then((ok) => {
      pending.current = null
      setSaving(false)
      setTitleFailed(!ok)
    })
  }

  /**
   * Restores the saved title and ends the edit without sending anything. The blur this causes runs with the old draft
   * still in scope, so it is told not to save. A keyboard user (focus on the Cancel button) is put back in the field.
   */
  function cancel() {
    setTitleFailed(false)
    onDismissFailure()
    onDraft(title)
    const active = document.activeElement
    skipCommit.current = true
    if (active instanceof HTMLElement && active !== field.current && area.current?.contains(active)) field.current?.focus()
    else field.current?.blur()
    skipCommit.current = false
  }

  function onAreaBlur(event: FocusEvent<HTMLDivElement>) {
    // Focus moving to the title's own buttons (or back) is not the end of editing.
    if (event.relatedTarget instanceof Node && area.current?.contains(event.relatedTarget)) return
    if (held.current) folding.current = true
    else setEditing(false)
    if (skipCommit.current) {
      skipCommit.current = false
      return
    }
    // Sent again here, it is refused again, and the choice's buttons are disabled under the very press that left the field.
    if (inConflict) return
    commit(true)
  }

  if (!canEdit) {
    return (
      <div className="ticket-title-read">
        <h2 ref={reading} className={expanded ? 'ticket-title is-expanded' : 'ticket-title'}>{title}</h2>
        {clipped || expanded ? (
          <button type="button" className="link-button ticket-title-more" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
            {expanded ? t('work.title.showLess') : t('work.title.showAll')}
          </button>
        ) : null}
      </div>
    )
  }

  const length = shortLength(draft)
  const count = shortState(length, TITLE_MAX)
  const over = count === 'over'
  const showFailure = titleFailed && failed
  return (
    <div ref={area} className={['ticket-title-edit', editing ? 'is-editing' : '', showFailure ? 'is-failed' : '', over ? 'is-over' : ''].filter(Boolean).join(' ')} onFocus={() => { folding.current = false; setEditing(true) }} onBlur={onAreaBlur}>
      {showFailure ? (
        <div className="ticket-title-error" role="alert">
          <p>{t(lost ? 'lost.save' : 'work.title.saveFailed')}</p>
          <span className="ticket-title-error-actions">
            <button type="button" className="btn btn-secondary" onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={() => { setTitleFailed(false); onDismissFailure(); commit() }}>{t('work.title.retry')}</button>
            <button type="button" className="btn btn-ghost" aria-label={t('work.title.cancelLabel')} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={cancel}>{t('work.title.cancel')}</button>
          </span>
        </div>
      ) : null}
      <textarea
        ref={field}
        rows={1}
        className="ticket-title-input"
        aria-label={t('work.field.title')}
        aria-describedby={editing || showFailure || over ? 'ticket-title-meta' : undefined}
        aria-invalid={over || undefined}
        data-limit-over={over ? 'true' : undefined}
        aria-busy={saving || undefined}
        value={draft}
        readOnly={saving || offered}
        // Coming back from the offer (Shift+Tab) is not choosing the field again, or the focus could not get past it.
        onFocus={(event) => { if (offered && !(event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-kept-edit]'))) onChooseOffer?.() }}
        onClick={offered ? onChooseOffer : undefined}
        onChange={(event) => { sent.current = null; onDraft(singleLineTitle(event.target.value)) }}
        onBeforeInput={(event: FormEvent<HTMLTextAreaElement>) => {
          const type = (event.nativeEvent as InputEvent).inputType
          if (type === 'insertLineBreak' || type === 'insertParagraph') event.preventDefault()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault()
            if (over) return
            commit()
            event.currentTarget.blur()
          } else if (event.key === 'Enter') {
            // Enter while an IME composes only ends the composition; it never adds a line.
          } else if (event.key === 'Escape' && draft !== title) {
            // Escape restores the saved title and keeps the field (a second Escape is the panel's).
            event.preventDefault()
            setTitleFailed(false)
            onDismissFailure()
            onDraft(title)
          }
        }}
      />
      {/* The six lines are meant so; this says that there is more (the field itself scrolls while it is typed in). */}
      {expanded || (clipped && !editing) ? (
        <button type="button" className="link-button ticket-title-more" aria-expanded={expanded} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={() => setExpanded((open) => !open)}>
          {expanded ? t('work.title.showLess') : t('work.title.showAll')}
        </button>
      ) : null}
      {(editing && !offered) || showFailure || over ? <div className="ticket-title-meta" id="ticket-title-meta">
        <span className="ticket-title-hint">{saving ? <span role="status">{t('work.title.saving')}</span> : <span className="keyboard-hint">{t('work.title.hint')}</span>}</span>
        {count === 'normal'
          ? <span className="ticket-title-count" aria-label={`${t('work.title.count')} ${String(length)}/${String(TITLE_MAX)}`}>{length}/{TITLE_MAX}</span>
          : <ShortCount id="ticket-title-count" length={length} max={TITLE_MAX} state={count} shown quiet={null} onDemand />}
        <button type="button" className="btn btn-ghost ticket-title-cancel" aria-label={t('work.title.cancelLabel')} disabled={saving} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={cancel}>{t('work.title.cancel')}</button>
        <button type="button" className="btn btn-secondary ticket-title-save" aria-label={t('work.title.saveLabel')} disabled={saving} onPointerDown={keepFocus} onMouseDown={keepFocus} onClick={() => { if (over) { field.current?.focus(); return } commit(); field.current?.blur() }}>{t('work.title.save')}</button>
      </div> : null}
    </div>
  )
}
