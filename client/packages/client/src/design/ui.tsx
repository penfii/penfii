import { cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type HTMLAttributes, type KeyboardEvent, type ReactNode, type RefObject, type SelectHTMLAttributes } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { ShortCount } from '../ui/ShortCountLine'
import { shortLength, shortState } from '../ui/shortCount'
import { focusIsLost, focusMainRegion } from './focusMain'
import { CloseIcon } from './icons'
import { useSheetBack } from './sheetHistory'
import { ModalContext, useScrollLock } from './sheetBehavior'
import { useIsMobile } from './useIsMobile'
import './sheet.css'

export function useDismiss(open: boolean, onClose: () => void, ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return
    function onPointer(event: MouseEvent) {
      if (!ref.current?.contains(event.target as Node)) onClose()
    }
    document.addEventListener('mousedown', onPointer)
    return () => document.removeEventListener('mousedown', onPointer)
  }, [open, onClose, ref])
}

/** Up to two letters or digits to stand for a name; brackets, emoji and other marks are skipped ("[QA] Invitee" is QI). */
export function initials(name: string): string {
  const letters = (word: string) => [...word].filter((char) => /[\p{L}\p{N}]/u.test(char))
  const words = name.trim().split(/\s+/).map(letters).filter((word) => word.length > 0)
  if (words.length === 0) return '?'
  if (words.length === 1) return words[0].slice(0, 2).join('').toUpperCase()
  return `${words[0][0]}${words[1][0]}`.toUpperCase()
}

/** `initial`: one letter, for a circle of 20 px, or one of an overlapping group (the member stack in a header, CA-19). */
/**
 * `asIcon`: the avatar is the picture on a button or link whose accessible name is the person's name, not the two letters. The
 * letters are then drawn by CSS (`data-initials`), so they are no text of the control and WCAG 2.5.3 (Label in Name) has none to match.
 */
export function Avatar({ name, userId, hasAvatar, revision, initial, asIcon }: { name: string; userId?: string; hasAvatar?: boolean; revision?: number; initial?: boolean; asIcon?: boolean }) {
  // The address that failed, not "failed": a new photo has another address and is asked for again.
  const [failed, setFailed] = useState<string>()
  const src = userId && hasAvatar ? `/v1/users/${userId}/avatar${revision === undefined ? '' : `?v=${String(revision)}`}` : undefined
  if (src && failed !== src) {
    return (
      <span className="avatar has-photo" aria-hidden="true">
        <img src={src} alt="" onError={() => setFailed(src)} />
      </span>
    )
  }
  const letters = initial ? [...initials(name)][0] : initials(name)
  if (asIcon) return <span className="avatar" aria-hidden="true" data-initials={letters} />
  return (
    <span className="avatar" aria-hidden="true">
      {letters}
    </span>
  )
}

export function Button({
  variant = 'primary',
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger' }) {
  return <button {...props} className={['btn', `btn-${variant}`, className].filter(Boolean).join(' ')} />
}

/** A button that shows an icon and is named by `label` (also its tooltip), for repeated controls. */
export function IconButton({
  label,
  className,
  children,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'title'> & { label: string }) {
  return (
    <button type="button" {...props} className={['icon-button', className].filter(Boolean).join(' ')} aria-label={label} title={label}>
      {children}
    </button>
  )
}

/**
 * What a form asks of a field, shown the same way in every form (PFI-089): `required` must be filled, `recommended` helps
 * others, `optional` may stay empty, `auto` is filled by Penfii unless the person changes it.
 */
export type FieldNeed = 'required' | 'recommended' | 'optional' | 'auto'

/**
 * A labelled form control. `need`, `readOnly` and `error` are the common field states: the mark beside the label, the
 * read-only look, and an error under the field. The single control inside gets `aria-required`, `aria-invalid`,
 * `aria-describedby` (state, error) and `readOnly` from them. The error sits outside the label so the control's name
 * stays the label; the state is read as a description, not as part of the name.
 */
export function Field({
  label,
  hint,
  badge,
  need,
  readOnly = false,
  error,
  limit,
  children,
}: {
  label: string
  hint?: string
  /** A short mark beside the label (for example "Changed"); decoration only, hidden from assistive technology. */
  badge?: string
  need?: FieldNeed
  readOnly?: boolean
  /** Why the value cannot be used; shown under the field and announced. */
  error?: string | null
  /**
   * The server's limit on the text in the control (PFI-139), counted as the server counts: trimmed, one per Unicode scalar,
   * never cut. From the last tenth of the limit a line under the field says how many are left, and over it says how many
   * to take out; the control is then `aria-invalid` and marked `data-limit-over`, which `focusFirstOver` looks for.
   */
  limit?: { value: string; max: number }
  children: ReactNode
}) {
  const { t } = useI18n()
  const id = useId()
  const state = [need ? t(`field.need.${need}`) : null, readOnly ? t('field.readOnly') : null].filter(Boolean).join(' · ')
  const ids = { hint: `${id}-hint`, state: `${id}-state`, error: `${id}-error`, count: `${id}-count` }
  const count = limit ? shortLength(limit.value) : 0
  const counted = limit ? shortState(count, limit.max) : 'normal'
  // The hint is inside the label, so it is already part of the name; the state and the error are descriptions.
  const describedBy = [state ? ids.state : null, counted !== 'normal' ? ids.count : null, error ? ids.error : null].filter(Boolean).join(' ') || undefined
  let control = children
  if (isValidElement<FieldControlProps>(children)) {
    const own = children.props
    const textEntry = typeof children.type === 'string' && (children.type === 'input' || children.type === 'textarea')
    control = cloneElement(children, {
      'aria-required': need === 'required' ? true : own['aria-required'],
      'aria-invalid': error || counted === 'over' ? true : own['aria-invalid'],
      ...(counted === 'over' ? { 'data-limit-over': 'true' } : {}),
      'aria-describedby': [own['aria-describedby'], describedBy].filter(Boolean).join(' ') || undefined,
      ...(readOnly ? (textEntry ? { readOnly: true } : { 'aria-readonly': true }) : {}),
    })
  }
  const className = ['field', need ? `is-${need}` : null, readOnly ? 'is-readonly' : null, error ? 'is-invalid' : null].filter(Boolean).join(' ')
  return (
    <>
      <label className={className}>
        <span className="field-label">
          {label}
          {state ? <small className="field-state" aria-hidden="true">{state}</small> : null}
          {badge ? <em className="field-badge" aria-hidden="true">{badge}</em> : null}
        </span>
        {control}
        {hint ? <small id={ids.hint} className="field-hint">{hint}</small> : null}
      </label>
      {state ? <span id={ids.state} className="visually-hidden">{state}</span> : null}
      {limit ? <ShortCount id={ids.count} length={count} max={limit.max} state={counted} shown={counted !== 'normal'} quiet={null} onDemand /> : null}
      {error ? <small id={ids.error} className="field-error field-error-block" role="alert">{error}</small> : null}
    </>
  )
}

type FieldControlProps = {
  'aria-required'?: boolean
  'aria-invalid'?: boolean | 'true' | 'false'
  'aria-describedby'?: string
  'aria-readonly'?: boolean
  'data-limit-over'?: 'true'
  readOnly?: boolean
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} />
}

/**
 * How a dialog is shown on a phone. `sheet` is a short decision at the bottom of the screen;
 * `full` fills the screen, for a dialog that asks for text or a choice from a list. The default
 * is `sheet`; wider screens show every dialog the same way.
 */
export type DialogPresentation = 'sheet' | 'full'

/**
 * How wide a dialog is on a desktop window: `sm` (28.75rem, the default: a confirmation or a short form), `md` (40rem),
 * `lg` (64rem: a list beside a form) or `full` (the whole window). All sizes stop short of the window and scroll their body
 * inside a head that stays in view; on a phone `presentation` decides and the size is ignored.
 */
export type DialogSize = 'sm' | 'md' | 'lg' | 'full'

const isField = (element: HTMLElement) => {
  if (element instanceof HTMLInputElement) return element.type !== 'hidden' && !element.disabled && !element.readOnly
  if (element instanceof HTMLTextAreaElement) return !element.disabled && !element.readOnly
  if (element instanceof HTMLSelectElement) return !element.disabled
  return element.getAttribute('contenteditable') === 'true'
}
const isFocusable = (element: HTMLElement) =>
  isField(element) || (element instanceof HTMLButtonElement && !element.disabled) || element.matches('a[href]') || (element.hasAttribute('tabindex') && element.getAttribute('tabindex') !== '-1')

const chosenOf = (element: HTMLElement | undefined, all: HTMLElement[]) =>
  element instanceof HTMLInputElement && element.type === 'radio'
    ? all.find((other) => other instanceof HTMLInputElement && other.type === 'radio' && other.name === element.name && other.checked && isField(other)) ?? element
    : element

/**
 * First focus of a dialog: the element that asks for it (`data-autofocus`), else the first enabled form field of the
 * body (people start typing at once), else the link of what the body shows (`aria-current`, a dialog with its own
 * sidebar), else the first focusable of the body, else the close button. A confirmation
 * without fields marks its safe answer with `data-autofocus`. In a group of radio buttons it is the chosen one, as with Tab:
 * on another one, Space would change the choice.
 */
function initialFocus(dialog: HTMLDialogElement) {
  const all = [...(dialog.querySelector<HTMLElement>('.dialog-body')?.querySelectorAll<HTMLElement>('*') ?? [])].filter((element) => element.closest('[hidden], [aria-hidden="true"]') === null)
  const target = dialog.querySelector<HTMLElement>('[data-autofocus]') ?? chosenOf(all.find(isField), all) ?? all.find((element) => element.hasAttribute('aria-current') && isFocusable(element)) ?? all.find(isFocusable) ?? dialog.querySelector<HTMLElement>('.dialog-head button')
  // A window lower than the dialog (a 400 % zoom) would scroll it to the button that takes the focus, past the title and
  // the text to be read before that button is pressed. It stays at the top instead, with the focus on the dialog itself.
  // Decided before anything is focused: WebKit scrolls to the focused element only later, too late to be seen here.
  const past = target && !isField(target) && dialog.scrollHeight > dialog.clientHeight && target.getBoundingClientRect().bottom > dialog.getBoundingClientRect().bottom
  if (!past) {
    target?.focus()
    return
  }
  dialog.tabIndex = -1
  dialog.focus({ preventScroll: true })
  dialog.scrollTop = 0
}

export function Dialog({
  open,
  title,
  onClose,
  children,
  presentation = 'sheet',
  size = 'sm',
  closeWithBack = true,
  closeOnOutsideClick = false,
  bodyProps,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
  presentation?: DialogPresentation
  size?: DialogSize
  /** On a phone the system Back closes the dialog first. A dialog that answers a navigation the router is holding back opts out. */
  closeWithBack?: boolean
  /** A click on the dimmed page outside the box closes it (a pick-and-go box such as Quick jump); a click inside, padding included, does not. */
  closeOnOutsideClick?: boolean
  /** Listeners on the body, for a wrapper that watches what is done in it (`TypedDialog`). */
  bodyProps?: HTMLAttributes<HTMLDivElement>
}) {
  const { t } = useI18n()
  const mobile = useIsMobile()
  const ref = useRef<HTMLDialogElement>(null)
  // The page behind a modal does not scroll at any width.
  useScrollLock(open)
  useSheetBack(open && closeWithBack, onClose)
  const titleId = useId()
  // What had focus when the dialog opened. A dialog that closes in place gives focus back by itself; one that
  // is removed while open (callers mount one on demand) would drop it on <body>, so it is given back here.
  const opener = useRef<HTMLElement | null>(null)
  // Whether it is shown: only a dialog removed while shown has focus to give back. One that was never opened (or was
  // closed) and goes away with its frame (a resize across the phone width, a closing ticket panel that holds several)
  // leaves focus where it is (KB-PANEL: the panel gives it back to its opener).
  const shown = useRef(false)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    shown.current = open
    if (open && !dialog.open) {
      // <body> is not something to go back to (an address that opened the dialog directly).
      opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
      dialog.showModal()
      initialFocus(dialog)
    }
    if (!open && dialog.open) {
      dialog.close()
      if (!opener.current?.isConnected) setTimeout(() => { if (focusIsLost()) focusMainRegion() })
    }
  }, [open])
  useEffect(() => {
    return () => {
      if (!shown.current) return
      const back = opener.current
      setTimeout(() => {
        if (!focusIsLost()) return
        if (back?.isConnected) back.focus()
        else focusMainRegion()
      })
    }
  }, [])
  return (
    <dialog
      ref={ref}
      className="dialog"
      data-presentation={presentation}
      data-size={size}
      aria-labelledby={titleId}
      // `close` and `cancel` do not bubble in the page, but React passes them on to the dialogs around this one: a
      // dialog opened from inside another (signing in again, a confirmation) closing must not close its parent.
      // The browser fires `close` later, as a task of its own. Input runs first, so the owner may have closed the dialog
      // and asked again (Esc, Keep editing, Esc) before it arrives: a dialog that is open again is not closed by it. Nor is
      // a dialog the owner closed itself reported as closed by the person: that call came after the choice that closed it
      // and undid it ("Continue here" opened a draft and went back to the Doc home, PFI-258).
      onClose={(event) => {
        if (event.target === ref.current && !ref.current.open && shown.current) onClose()
      }}
      // A sheet closes when its dimmed backdrop is tapped (the click lands on the dialog element itself).
      onClick={(event) => {
        if (event.target !== ref.current) return
        if (mobile && presentation === 'sheet') {
          onClose()
          return
        }
        if (!closeOnOutsideClick) return
        const box = ref.current.getBoundingClientRect()
        const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom
        if (outside) onClose()
      }}
      onCancel={(event) => {
        if (event.target !== ref.current) return
        event.preventDefault()
        onClose()
      }}
    >
      <div className="dialog-head">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label={t('close')}>
          <CloseIcon />
        </button>
      </div>
      <ModalContext.Provider value={ref}>
        <div {...bodyProps} className="dialog-body">{children}</div>
      </ModalContext.Provider>
    </dialog>
  )
}

/** `dismissLabel` replaces "Go back" where the question keeps work going ("Keep editing"); it is never a bare "Cancel" (M45). */
type ConfirmOptions = { title: string; body: string; /** A second line under the body. */ detail?: string; confirmLabel: string; tone?: 'danger' | 'primary'; dismissLabel?: string }

/**
 * One confirmation for every destructive action, in place of the browser's `confirm()`.
 * `confirm(...)` resolves true or false; render `dialog` once in the calling component.
 */
export function useConfirm() {
  const { t } = useI18n()
  const [pending, setPending] = useState<(ConfirmOptions & { settle: (ok: boolean) => void }) | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const confirm = useCallback((options: ConfirmOptions) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return new Promise<boolean>((resolve) => setPending({ ...options, settle: resolve }))
  }, [])
  const answer = (ok: boolean) => {
    pending?.settle(ok)
    setPending(null)
    // An unmounted dialog does not hand focus back by itself.
    opener.current?.focus()
  }
  const dialog = pending === null ? null : (
    <Dialog open title={pending.title} onClose={() => answer(false)}>
      <p className="confirm-body">{pending.body}</p>
      {pending.detail ? <p className="confirm-body">{pending.detail}</p> : null}
      <div className="dialog-actions">
        <Button type="button" variant="secondary" data-autofocus onClick={() => answer(false)}>{pending.dismissLabel ?? t('goBack')}</Button>
        <Button type="button" variant={pending.tone === 'primary' ? 'primary' : 'danger'} onClick={() => answer(true)}>{pending.confirmLabel}</Button>
      </div>
    </Dialog>
  )
  return { confirm, dialog }
}

export function EmptyState({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <section className="empty-state">
      <h2>{title}</h2>
      <p>{body}</p>
      {children ? <div className="empty-actions">{children}</div> : null}
    </section>
  )
}

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'accent' | 'preview' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>
}

export function Tabs({
  tabs,
  value,
  onChange,
  idPrefix,
}: {
  tabs: Array<{ id: string; label: string; /** Shown after the label, in the tab's name too. */ count?: number; /** The count is a minimum: shown as `12+`. */ countMore?: boolean }>
  value: string
  onChange: (id: string) => void
  /** Makes each tab `${idPrefix}-tab-${id}` and points it at the panel `${idPrefix}-${id}`, so a panel can name its tab. */
  idPrefix?: string
}) {
  // The arrow keys move between the tabs (and select, as the tabs show one panel each); only the chosen tab is in the Tab order.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
    if (!keys.includes(event.key)) return
    const at = tabs.findIndex((tab) => tab.id === value)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (at + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
    const target = tabs[next]
    if (!target) return
    event.preventDefault()
    onChange(target.id)
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }
  return (
    <div className="tabs" role="tablist" onKeyDown={onKeyDown}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          id={idPrefix ? `${idPrefix}-tab-${tab.id}` : undefined}
          aria-controls={idPrefix ? `${idPrefix}-${tab.id}` : undefined}
          aria-selected={value === tab.id}
          tabIndex={value === tab.id ? 0 : -1}
          className={value === tab.id ? 'tab active' : 'tab'}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.count !== undefined ? <>{" "}<span className="tab-count">{tab.countMore ? `${String(tab.count)}+` : tab.count}</span></> : null}
        </button>
      ))}
    </div>
  )
}

