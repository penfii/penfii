export type Rect = { left: number; top: number; width: number; height: number }
export type Viewport = { left: number; top: number; width: number; height: number }
export type Placement = { left: number; top: number; maxHeight: number; side: 'above' | 'below' }

/**
 * Where a menu goes next to a caret, in viewport coordinates: below the caret line when it fits, otherwise on the side
 * with more room (its height then shrinks to the room it has). It never leaves the viewport sideways. `viewport` is the
 * visual viewport, so an open soft keyboard on a phone counts as the edge.
 */
export function placeMenu(caret: Rect, menu: { width: number; height: number }, viewport: Viewport, gap = 4, margin = 8): Placement {
  const below = viewport.top + viewport.height - (caret.top + caret.height) - gap - margin
  const above = caret.top - viewport.top - gap - margin
  const side: 'above' | 'below' = menu.height <= below || below >= above ? 'below' : 'above'
  const room = Math.max(0, side === 'below' ? below : above)
  const height = Math.min(menu.height, room)
  const top = side === 'below' ? caret.top + caret.height + gap : caret.top - gap - height
  const maxLeft = viewport.left + viewport.width - menu.width - margin
  const left = Math.max(viewport.left + margin, Math.min(caret.left, maxLeft))
  return { left, top, maxHeight: height, side }
}
