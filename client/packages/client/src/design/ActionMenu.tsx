import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { MoreIcon } from './icons'
import { Sheet, SheetRow } from './Sheet'
import { useDismiss } from './ui'
import { useIsMobile } from './useIsMobile'

export type ActionItem = {
  key: string
  label: string
  /** An action that takes a moment before it navigates returns its promise: the menu (a sheet on a phone owns a history entry and steps back off it) stays until it settles, so its Back cannot undo the move. */
  onSelect: () => void | Promise<void>
  /** A destructive action is set apart and coloured. */
  danger?: boolean
  disabled?: boolean
  /** A second line under the label: what the action asks of the person, or why it is dimmed. */
  hint?: string
}

/**
 * The "more actions" button of a row: one button for the actions that are not the row's main purpose,
 * a menu on a desktop and a bottom sheet on a phone. A destructive action sits last and is marked; what
 * it does is still asked for by the caller (a confirmation), the menu only offers it.
 */
export function ActionMenu({ label, items, triggerProps }: { /** Names the button, so one row's menu is not another's: "Actions for Mina". */ label: string; items: ActionItem[]; /** Data attributes a caller finds the button by (to return the focus to it). */ triggerProps?: Record<`data-${string}`, string> }) {
  const mobile = useIsMobile()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<CSSProperties | undefined>(undefined)
  useDismiss(open && !mobile, () => setOpen(false), root)
  useEffect(() => {
    if (open && !mobile) root.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus()
  }, [open, mobile])
  // The panel is `position: fixed`, placed from the button: a table wrapper that scrolls sideways clips
  // an absolutely placed menu (the last rows' actions were cut off). It opens upwards when there is no
  // room below, and follows the button when the page scrolls or resizes.
  useLayoutEffect(() => {
    if (!open || mobile) {
      setPlace(undefined)
      return
    }
    const reposition = () => {
      if (!trigger.current) return
      const button = trigger.current.getBoundingClientRect()
      const height = panel.current?.offsetHeight ?? 0
      const below = button.bottom + 4
      const up = below + height > window.innerHeight && button.top - 4 - height >= 0
      setPlace({ position: 'fixed', right: Math.max(8, window.innerWidth - button.right), top: up ? button.top - 4 - height : below })
    }
    reposition()
    window.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', reposition)
    return () => {
      window.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', reposition)
    }
  }, [open, mobile])
  if (items.length === 0) return null

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }
  function pick(item: ActionItem) {
    // The chosen row is about to leave with the menu. What a panel or a dialog opened by the action records as "the control I came
    // from" (it takes the focused element) has to be the button that stays, or closing it finds nothing to return to (M66).
    if (!mobile) trigger.current?.focus()
    const result = item.onSelect()
    if (result instanceof Promise) void result.finally(() => setOpen(false))
    else setOpen(false)
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!open || mobile) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      // A dimmed item that says why (aria-disabled) stays reachable, so a keyboard or screen-reader user hears the reason; a plainly disabled one does not.
      const rows = [...root.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')]
      const at = rows.indexOf(document.activeElement as HTMLElement)
      const step = event.key === 'ArrowDown' ? 1 : -1
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : (at + step + rows.length) % rows.length
      rows[next]?.focus()
    } else if (event.key === 'Tab') {
      setOpen(false)
    }
  }

  return (
    <div className="action-menu" ref={root} onKeyDown={onKeyDown}>
      <button ref={trigger} type="button" className="icon-button" {...triggerProps} aria-haspopup={mobile ? 'dialog' : 'menu'} aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen((value) => !value)}>
        <MoreIcon />
      </button>
      {open && !mobile ? (
        <div className="action-menu-panel" ref={panel} style={place} role="menu" aria-label={label}>
          {items.map((item) => (
            <button key={item.key} type="button" role="menuitem" className={item.danger ? 'action-menu-item danger' : 'action-menu-item'} disabled={item.disabled && !item.hint} aria-disabled={item.disabled && item.hint ? true : undefined} onClick={() => { if (!item.disabled) pick(item) }}>{item.label}{item.hint ? <small className="action-menu-hint">{item.hint}</small> : null}</button>
          ))}
        </div>
      ) : null}
      <Sheet open={open && mobile} title={label} onClose={() => setOpen(false)}>
        {items.map((item) => <SheetRow key={item.key} danger={item.danger} disabled={item.disabled} onClick={() => pick(item)}>{item.label}{item.hint ? <small className="action-menu-hint">{item.hint}</small> : null}</SheetRow>)}
      </Sheet>
    </div>
  )
}
