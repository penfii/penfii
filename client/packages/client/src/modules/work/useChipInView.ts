import { useEffect, useRef, type FocusEvent } from 'react'

/** Moves only the row's own `scrollLeft`: `scrollIntoView` could move the Ticket with it. A chip already in the row moves nothing. */
function bringIntoRow(row: Element, chip: Element) {
  const view = row.getBoundingClientRect()
  const own = chip.getBoundingClientRect()
  if (own.left < view.left) row.scrollLeft += own.left - view.left
  else if (own.right > view.right) row.scrollLeft += own.right - view.right
}

/**
 * A Ticket panel's row of section chips is one line that scrolls sideways when the panel is narrow. The chip of the section
 * in view is brought into the row when that section changes, and so is a chip the keyboard reaches (a browser leaves one
 * that is partly out as it is). A chip that is pressed is not moved from under the finger.
 */
export function useChipInView(active: string | null) {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    const chip = ref.current?.querySelector('[aria-current="true"]')
    if (ref.current && chip) bringIntoRow(ref.current, chip)
  }, [active])
  const onFocus = (event: FocusEvent<HTMLElement>) => {
    if (event.target.matches(':focus-visible')) bringIntoRow(event.currentTarget, event.target)
  }
  return { ref, onFocus }
}
