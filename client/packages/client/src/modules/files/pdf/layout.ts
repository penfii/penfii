/** The arithmetic of the PDF viewer's page column, apart from the screen so it can be checked without one. */

export const PAGE_GAP = 12
/** The pages drawn on each side of the visible ones. The rest are released. */
export const PAGE_BUFFER = 1
export const MIN_SCALE = 0.25
export const MAX_SCALE = 5
export const ZOOM_STEP = 1.25
/** The most device pixels one page's canvas may have (about 64 MB of colour). */
export const MAX_CANVAS_PIXELS = 16_000_000

export type Fit = 'width' | 'page' | 'custom'
export type Size = { width: number; height: number }

export function clampPage(page: number, total: number): number {
  if (!Number.isFinite(page)) return 1
  return Math.min(Math.max(Math.round(page), 1), Math.max(total, 1))
}

export function clampScale(scale: number): number {
  return Math.min(Math.max(scale, MIN_SCALE), MAX_SCALE)
}

/** The scale at which a page of `page` size fills the `view` by width, or lies whole in it; `inset` is kept free on each side. */
export function fitScale(mode: Exclude<Fit, 'custom'>, page: Size, view: Size, inset = 16): number {
  const room = { width: Math.max(view.width - inset * 2, 1), height: Math.max(view.height - inset * 2, 1) }
  const byWidth = room.width / page.width
  return clampScale(mode === 'width' ? byWidth : Math.min(byWidth, room.height / page.height))
}

/** Top edge of every page in the column, and the column's height. */
export function columnOf(heights: readonly number[], gap = PAGE_GAP): { tops: number[]; height: number } {
  const tops: number[] = []
  let at = gap
  for (const height of heights) {
    tops.push(at)
    at += height + gap
  }
  return { tops, height: at }
}

/** The page that shows most of the view (1-based); the earlier one when two show the same. */
export function pageInView(tops: readonly number[], heights: readonly number[], scrollTop: number, viewHeight: number): number {
  let best = 0
  let bestShown = -1
  const bottom = scrollTop + viewHeight
  for (let index = 0; index < tops.length; index += 1) {
    const top = tops[index] ?? 0
    const shown = Math.min(bottom, top + (heights[index] ?? 0)) - Math.max(scrollTop, top)
    if (shown > bestShown) {
      best = index
      bestShown = shown
    } else if (top > bottom) break
  }
  return best + 1
}

/** The pages (1-based, inclusive) that touch the view or sit within the buffer of it: the ones kept drawn. */
export function keptPages(tops: readonly number[], heights: readonly number[], scrollTop: number, viewHeight: number, buffer = PAGE_BUFFER): [number, number] {
  let first = tops.length
  let last = 0
  const bottom = scrollTop + viewHeight
  for (let index = 0; index < tops.length; index += 1) {
    const top = tops[index] ?? 0
    if (top + (heights[index] ?? 0) < scrollTop) continue
    if (top > bottom) break
    first = Math.min(first, index + 1)
    last = Math.max(last, index + 1)
  }
  if (last === 0) return [1, Math.min(1 + buffer, tops.length)]
  return [Math.max(first - buffer, 1), Math.min(last + buffer, tops.length)]
}

/** Device pixels per css pixel for a page of `size` css pixels: the screen's, lowered so the canvas stays within `MAX_CANVAS_PIXELS`. */
export function outputRatio(size: Size, devicePixelRatio: number): number {
  const wanted = Math.max(devicePixelRatio, 1)
  const area = size.width * size.height
  if (area <= 0) return wanted
  return Math.max(Math.min(wanted, Math.sqrt(MAX_CANVAS_PIXELS / area)), 0.5)
}

/** "37%" for a known total; nothing when the size is not known, so no number is made up. */
export function percent(loaded: number, total: number | null): number | null {
  if (total === null || total <= 0) return null
  return Math.min(100, Math.floor((loaded / total) * 100))
}
