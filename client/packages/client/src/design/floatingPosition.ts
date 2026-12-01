export type Rect = { top: number; right: number; bottom: number; left: number; width: number; height: number }

export type FloatingOptions = {
  /**
   * `block` (default) opens below the anchor, or above it when there is more room there. `inline` opens beside the
   * anchor, after its right edge (a vertical rail's menus), and falls back to `block` when that side has no room.
   */
  placement?: 'block' | 'inline'
  /**
   * The anchor edge the panel lines up with. For `block` the horizontal one (`end`, the default: the panel's right edge
   * meets the anchor's); for `inline` the vertical one (`end`: the panel's bottom meets the anchor's bottom).
   */
  align?: 'start' | 'end'
  /** Space kept free at the viewport's edges. */
  margin?: number
  /** Space between the anchor and the panel. */
  gap?: number
}

/**
 * Fixed-position coordinates for a menu or popover, kept inside the viewport. `maxHeight`/`maxWidth` are what the panel
 * may take there; a longer panel scrolls inside itself.
 */
export function floatingMenuPosition(anchor: Rect, popup: Pick<Rect, 'width' | 'height'>, viewport: { width: number; height: number }, options: FloatingOptions = {}) {
  const { placement = 'block', align = 'end', margin = 8, gap = 4 } = options
  const maxHeight = Math.max(0, viewport.height - margin * 2)
  const maxWidth = Math.max(0, viewport.width - margin * 2)
  const width = Math.min(popup.width, maxWidth)
  const height = Math.min(popup.height, maxHeight)
  // Kept inside on both sides, also when the trigger itself has left the viewport (the list scrolled, the window
  // shrank while the menu was open).
  const clampTop = (wanted: number) => Math.max(margin, Math.min(wanted, viewport.height - margin - height))
  const clampLeft = (wanted: number) => Math.max(margin, Math.min(wanted, viewport.width - width - margin))
  if (placement === 'inline' && viewport.width - anchor.right - gap - margin >= width) {
    return { top: clampTop(align === 'end' ? anchor.bottom - height : anchor.top), left: anchor.right + gap, maxHeight, maxWidth }
  }
  const below = viewport.height - anchor.bottom - gap - margin
  const above = anchor.top - gap - margin
  const openBelow = popup.height <= below || below >= above
  const top = clampTop(openBelow ? anchor.bottom + gap : anchor.top - gap - height)
  const left = clampLeft(align === 'end' ? anchor.right - width : anchor.left)
  return { top, left, maxHeight, maxWidth }
}
