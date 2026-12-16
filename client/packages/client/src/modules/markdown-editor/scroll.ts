/** The element that scrolls `el` into view: the nearest ancestor that scrolls vertically, else the page. */
export function scrollParent(el: Element): Element {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node
  }
  return document.scrollingElement ?? document.documentElement
}

/**
 * Sets a growing textarea's height to its content, so it never scrolls inside. Shrinking it to measure would clamp the
 * scrolling ancestor for a moment; its position is put back in the same frame, so nothing jumps.
 */
export function fitHeight(el: HTMLTextAreaElement): void {
  const parent = scrollParent(el)
  const top = parent.scrollTop
  const border = el.offsetHeight - el.clientHeight
  el.style.height = 'auto'
  el.style.height = `${String(el.scrollHeight + border)}px`
  if (parent.scrollTop !== top) parent.scrollTop = top
}

/**
 * The first height in the window below the editor's own sticky tabs and tools (`.md-top`), where text is not covered by
 * them; 0 when they do not stick.
 */
export function belowStickyTools(editor: Element | null): number {
  const top = editor?.querySelector<HTMLElement>('.md-top')
  if (!top || getComputedStyle(top).position !== 'sticky') return 0
  const scroller = scrollParent(top)
  const origin = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top
  return origin + (parseFloat(getComputedStyle(top).top) || 0) + top.offsetHeight + 8
}

/** How much a page must scroll (positive: down) so the caret's line lies inside the visible band, with a margin; 0 when it does. */
export function caretScrollDelta(caret: { top: number; bottom: number }, visible: { top: number; bottom: number }, margin = 24): number {
  if (caret.bottom + margin > visible.bottom) return caret.bottom + margin - visible.bottom
  if (caret.top - margin < visible.top) return caret.top - margin - visible.top
  return 0
}

/** An on-screen keyboard is up when the visible part of the page is much shorter than the window (iOS keeps the window's height). */
export function keyboardIsUp(viewport: { height: number } | null | undefined, windowHeight: number): boolean {
  return !!viewport && windowHeight - viewport.height > 80
}
