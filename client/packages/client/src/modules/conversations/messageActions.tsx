import { useCallback, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from 'react'

/** One line of a message's menu (and of the phone's sheet): an icon, a text, and what it does. */
export type MenuEntry =
  | { kind: 'item'; id: string; label: string; icon: ReactNode; run: () => void; danger?: boolean; pressed?: boolean }
  | { kind: 'separator'; id: string }

/** The items of a menu, `role="menuitem"` buttons with their icon on the left; a separator has no role of its own. */
export function MenuEntries({ entries }: { entries: readonly MenuEntry[] }) {
  return (
    <>
      {entries.map((entry) => entry.kind === 'separator' ? (
        <hr key={entry.id} className="menu-separator" />
      ) : (
        <button
          key={entry.id}
          type="button"
          role="menuitem"
          className={entry.danger ? 'menu-danger' : undefined}
          aria-pressed={entry.pressed}
          onClick={entry.run}
        >
          <span className="menu-icon" aria-hidden="true">{entry.icon}</span>
          <span>{entry.label}</span>
        </button>
      ))}
    </>
  )
}

/** The controls a toolbar's arrow keys move between: marked `data-bar-item`, and not disabled. */
function barItems(bar: HTMLElement): HTMLElement[] {
  return [...bar.querySelectorAll<HTMLElement>('[data-bar-item]')].filter((item) => !item.hasAttribute('disabled'))
}

/**
 * Roving tabindex for a message's action bar (PFI-159, 19-C). The bar is one stop of the Tab key and only on the message
 * the reader is on (`active`); the arrow keys move between its controls. A control that is not the stop has `tabIndex -1`.
 * `count` is how many controls the bar has now.
 */
export function useRovingBar(active: boolean, count: number) {
  const bar = useRef<HTMLDivElement>(null)
  const [stop, setStop] = useState(0)
  // The stop is a position, so a control that appears or goes (the reply link, the reactions) cannot leave it pointing at nothing.
  const at = Math.min(stop, Math.max(0, count - 1))
  const tabIndexOf = useCallback((index: number) => (active && index === at ? 0 : -1), [active, at])
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const element = bar.current
    if (!element) return
    const items = barItems(element)
    const here = items.indexOf(event.target as HTMLElement)
    if (here < 0) return
    let next = -1
    if (event.key === 'ArrowRight') next = (here + 1) % items.length
    else if (event.key === 'ArrowLeft') next = (here - 1 + items.length) % items.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    if (next < 0) return
    event.preventDefault()
    items[next]?.focus()
  }, [])
  const onFocus = useCallback((event: { target: EventTarget }) => {
    const element = bar.current
    if (!element) return
    const at = barItems(element).indexOf(event.target as HTMLElement)
    if (at >= 0) setStop(at)
  }, [])
  return { bar, tabIndexOf, onKeyDown, onFocus }
}

/**
 * The name of the bar's control under the pointer or the keyboard, drawn by the bar and not by the control itself: a tip that
 * belongs to a 28px button counts as that button's own overflow (its text "wider than the control" at a larger text size).
 * A control names itself with `data-tip`; the tip hides when the pointer leaves, the focus goes, or a press opens something.
 */
export function useBarTip(bar: RefObject<HTMLDivElement | null>) {
  const [tip, setTip] = useState<{ text: string; left: number; end: boolean } | null>(null)
  const show = useCallback((target: EventTarget | null) => {
    const element = bar.current
    const control = target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null
    if (!element || !control || control.getAttribute('aria-expanded') === 'true') {
      setTip(null)
      return
    }
    const box = control.getBoundingClientRect()
    setTip({ text: control.dataset.tip ?? '', left: box.left - element.getBoundingClientRect().left + box.width / 2, end: control.classList.contains('more-toggle') })
  }, [bar])
  const handlers = {
    onPointerOver: (event: PointerEvent<HTMLElement>) => { if (event.pointerType !== 'touch') show(event.target) },
    onPointerLeave: () => setTip(null),
    onFocus: (event: FocusEvent<HTMLElement>) => {
      let visible = false
      try { visible = event.target.matches(':focus-visible') } catch { visible = false }
      if (visible) show(event.target)
    },
    onBlur: () => setTip(null),
    onClick: () => setTip(null),
  }
  return { tip, handlers }
}

/** The message row that comes `step` rows after (or before) this one in its list, or null at the end. */
export function siblingRow(row: HTMLElement, step: 1 | -1): HTMLElement | null {
  const list = row.closest('.scroller')
  if (!list) return null
  const rows = [...list.querySelectorAll<HTMLElement>('article.message[data-message-id]')]
  return rows[rows.indexOf(row) + step] ?? null
}
