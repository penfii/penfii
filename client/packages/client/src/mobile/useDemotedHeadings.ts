import { useLayoutEffect, useRef, type RefObject } from 'react'

/**
 * A phone screen has exactly one level-1 heading: the title of the push bar, or a hidden one on a root. The pages
 * inside bring their own `<h1>` for the desktop, so here they are announced one level down (`aria-level`), whenever
 * they appear. The visual size is untouched.
 *
 * It runs before the first paint (a layout effect): a heading that is on screen for one frame without the level is a
 * second level-1 heading for a screen reader and for a test that reads then. It follows the element the ref points to:
 * the shell swaps its page wrapper between `div` and `main`, and the new element's headings are demoted at once too.
 */
export function useDemotedHeadings(container: RefObject<HTMLElement | null>): void {
  const watching = useRef<{ root: HTMLElement; observer: MutationObserver } | null>(null)
  // After every render: the element may have been replaced, and a heading rendered by this commit is demoted before paint.
  useLayoutEffect(() => {
    const root = container.current
    if (watching.current?.root !== root) {
      watching.current?.observer.disconnect()
      watching.current = null
      if (root) {
        const observer = new MutationObserver(() => demote(root))
        observer.observe(root, { childList: true, subtree: true })
        watching.current = { root, observer }
      }
    }
    if (root) demote(root)
  })
  useLayoutEffect(() => () => {
    watching.current?.observer.disconnect()
    watching.current = null
  }, [])
}

function demote(root: HTMLElement): void {
  root.querySelectorAll('h1:not([aria-level])').forEach((heading) => heading.setAttribute('aria-level', '2'))
}
