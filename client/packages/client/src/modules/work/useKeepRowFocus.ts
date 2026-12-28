import { useEffect, useLayoutEffect, useRef } from 'react'

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]'
const keyOf = (row: Element) => row.getAttribute('data-ticket-id') ?? row.getAttribute('data-comment-id') ?? row.id

/**
 * A list that is read again while someone uses it (PFI-276) keeps the keyboard's place: a row that was moved in the page
 * gets the focus back, and when the row is gone the next row still there gets it, else the one before.
 */
export function useKeepRowFocus(selector = '[data-ticket-id]') {
  const held = useRef<string | null>(null)
  const order = useRef<string[]>([])
  useEffect(() => {
    // Where the person last put the focus or pointed: anywhere else than a row gives the place up.
    const note = (event: Event) => {
      const row = event.target instanceof Element ? event.target.closest(selector) : null
      held.current = row ? keyOf(row) : null
    }
    document.addEventListener('focusin', note)
    document.addEventListener('pointerdown', note)
    return () => {
      document.removeEventListener('focusin', note)
      document.removeEventListener('pointerdown', note)
    }
  }, [selector])
  useLayoutEffect(() => {
    const rows = [...document.querySelectorAll<HTMLElement>(selector)]
    const before = order.current
    order.current = rows.map(keyOf)
    const id = held.current
    // Taking the focused element out of the page leaves the focus on the body.
    if (id === null || document.activeElement !== document.body) return
    const at = before.indexOf(id)
    const near = at < 0 ? [id] : [id, ...before.slice(at + 1), ...before.slice(0, at).reverse()]
    const next = near.map((key) => rows.find((row) => keyOf(row) === key)).find((row) => row !== undefined)
    if (!next) return
    // The row's own control (open, link) before a checkbox or whatever else it holds.
    const target = next.matches(FOCUSABLE) ? next : next.querySelector<HTMLElement>('a[href], button') ?? next.querySelector<HTMLElement>(FOCUSABLE)
    target?.focus()
  })
}
