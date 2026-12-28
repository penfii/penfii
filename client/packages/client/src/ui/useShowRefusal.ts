import { useEffect, type RefObject } from 'react'

/**
 * A save refused because someone else saved first says why above the box, which in a long text is off screen while Save
 * only turns grey (UI-4 P-1). When that explanation appears it is brought into view and, unless the person is still in a
 * text box (their caret stays where it is), given the focus; it announces itself as an alert.
 */
export function useShowRefusal(refused: boolean, notice: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = refused ? notice.current : null
    if (!element) return
    element.scrollIntoView?.({ block: 'nearest' })
    if (!document.activeElement?.matches('textarea, input, [contenteditable="true"]')) element.focus({ preventScroll: true })
  }, [refused, notice])
}
