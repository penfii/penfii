import { useCallback, useRef } from 'react'

/**
 * When the control that has the focus inside `container` is removed (a checkbox that a saved role no longer has), the
 * browser drops the focus to the top of the page. This puts it on the row's `targetSelector` (its select) instead, so the
 * person stays where they were. Focus that moved elsewhere, or that the person took away by clicking out, is left alone.
 *
 * Returns a ref for the container: it attaches when the container appears (a table that waits for its data), not when the
 * component first renders.
 */
export function useFocusStays(rowSelector: string, targetSelector: string): (container: HTMLElement | null) => void {
  const detach = useRef<(() => void) | null>(null)
  return useCallback((root: HTMLElement | null) => {
    detach.current?.()
    detach.current = null
    if (!root) return
    let last: { control: Element; row: Element } | null = null
    /** The row whose control went away and whose target could not take the focus yet (a select disabled while it saves). */
    let waiting: Element | null = null
    const onFocusIn = (event: FocusEvent) => {
      const control = event.target
      if (!(control instanceof Element)) return
      const row = control.closest(rowSelector)
      last = row && root.contains(row) ? { control, row } : null
      waiting = null
    }
    // A control that lost the focus on purpose is still in the page after the event; a removed one is not.
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget !== null) return
      const control = event.target
      queueMicrotask(() => { if (last?.control === control && (control as Element).isConnected) last = null })
    }
    const settle = () => {
      if (waiting === null) return
      // The focus went somewhere else, or the row is gone: nothing to give back.
      if (!waiting.isConnected || (document.activeElement && document.activeElement !== document.body)) { waiting = null; return }
      const target = waiting.querySelector<HTMLElement>(targetSelector)
      if (!target || (target as HTMLSelectElement).disabled) return
      waiting = null
      target.focus()
    }
    const observer = new MutationObserver(() => {
      if (last && !last.control.isConnected) {
        waiting = last.row
        last = null
      }
      settle()
    })
    root.addEventListener('focusin', onFocusIn)
    root.addEventListener('focusout', onFocusOut)
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] })
    detach.current = () => {
      root.removeEventListener('focusin', onFocusIn)
      root.removeEventListener('focusout', onFocusOut)
      observer.disconnect()
    }
  }, [rowSelector, targetSelector])
}
