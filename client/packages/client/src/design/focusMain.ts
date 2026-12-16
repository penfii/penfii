/** Where a page's work is: the desktop frame's main column, the phone's, or a plain `<main>`. */
const MAIN = '.product-main, .mobile-main, main'

const shown = (element: HTMLElement) => element.getClientRects().length > 0

/**
 * Focus has nowhere to go back to: the layer was entered from its address, or what opened it has gone. It goes to the work
 * region's first visible heading, or else to the region itself (both reachable with `tabindex="-1"`), so the keyboard and a
 * screen reader continue from the page instead of the start of the document.
 */
export function focusMainRegion(): void {
  const main = document.querySelector<HTMLElement>(MAIN)
  if (!main) return
  const heading = [...main.querySelectorAll<HTMLElement>('h1, h2')].find(shown)
  const target = heading ?? main
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1')
  target.focus({ preventScroll: true })
}

/** True when focus has fallen out of the page, as it does when the focused element is removed. */
export function focusIsLost(): boolean {
  return document.activeElement === null || document.activeElement === document.body
}
