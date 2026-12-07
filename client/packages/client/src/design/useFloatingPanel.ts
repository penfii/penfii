import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { floatingMenuPosition, type FloatingOptions } from './floatingPosition'

type Position = ReturnType<typeof floatingMenuPosition>

/**
 * Closes an open menu or popover on a press outside it or on Escape. Unlike `useDismiss` it takes every element that
 * belongs to the panel (its trigger and a panel rendered elsewhere, in a portal), so a press on a menu item is not an
 * outside press, and it handles Escape. `onDismiss` is told which one it was, so the caller decides where focus goes.
 */
export function useOutsideDismiss(open: boolean, onDismiss: (reason: 'outside' | 'escape') => void, inside: ReadonlyArray<RefObject<HTMLElement | null>>) {
  const latest = useRef({ onDismiss, inside })
  latest.current = { onDismiss, inside }
  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && latest.current.inside.some((ref) => ref.current?.contains(target))) return
      latest.current.onDismiss('outside')
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // A modal dialog opened from inside the panel (a confirmation) closes first, on its own.
      const modal = event.target instanceof Element ? event.target.closest('dialog[open], [aria-modal="true"]') : null
      if (modal && latest.current.inside.some((ref) => ref.current?.contains(modal))) return
      event.preventDefault()
      event.stopPropagation()
      latest.current.onDismiss('escape')
    }
    document.addEventListener('pointerdown', onPointer, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onPointer, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open])
}

/**
 * The fixed-position style of an open floating panel, placed from its anchor by {@link floatingMenuPosition} and kept
 * inside the viewport while the window resizes, anything scrolls or the panel's own content changes size. A fixed panel
 * is not clipped by a scrolling ancestor (the stacked rail scrolls sideways) and adds nothing to that ancestor's scroll
 * area. The first render is hidden until it is measured; `placed` says when it is visible (focus can move into it).
 * `options` is read at each measure, so it may depend on the current layout.
 */
export function useFloatingPanel(open: boolean, anchor: RefObject<HTMLElement | null>, panel: RefObject<HTMLElement | null>, options: FloatingOptions | (() => FloatingOptions) = {}) {
  const [position, setPosition] = useState<Position | null>(null)
  const optionsRef = useRef(options)
  optionsRef.current = options
  useLayoutEffect(() => {
    if (!open) {
      setPosition(null)
      return
    }
    const update = () => {
      const from = anchor.current?.getBoundingClientRect()
      const box = panel.current
      if (!from || !box) return
      const current = typeof optionsRef.current === 'function' ? optionsRef.current() : optionsRef.current
      // Measured at its natural size: the limits of the previous placement must not decide the next one.
      // Taking the limits off lets the content show whole, which puts the panel's own scroll back at the top: the
      // position it had is kept, or a panel that is longer than the window could not be scrolled at all.
      const { maxHeight, maxWidth } = box.style
      const { scrollTop, scrollLeft } = box
      box.style.maxHeight = 'none'
      box.style.maxWidth = 'none'
      const size = { width: box.offsetWidth, height: box.offsetHeight }
      box.style.maxHeight = maxHeight
      box.style.maxWidth = maxWidth
      box.scrollTop = scrollTop
      box.scrollLeft = scrollLeft
      const next = floatingMenuPosition(from, size, { width: window.innerWidth, height: window.innerHeight }, current)
      setPosition((now) => (now && now.top === next.top && now.left === next.left && now.maxHeight === next.maxHeight && now.maxWidth === next.maxWidth ? now : next))
    }
    update()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    if (panel.current) observer?.observe(panel.current)
    window.addEventListener('resize', update)
    // What scrolls elsewhere (the anchor's list) may move the anchor; the panel's own scrolling moves nothing.
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && panel.current?.contains(event.target)) return
      update()
    }
    window.addEventListener('scroll', onScroll, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, anchor, panel])
  const style: CSSProperties = position
    ? { position: 'fixed', top: position.top, left: position.left, right: 'auto', bottom: 'auto', maxHeight: position.maxHeight, maxWidth: position.maxWidth, overflowY: 'auto', overscrollBehavior: 'contain', zIndex: 120, visibility: 'visible' }
    : { position: 'fixed', top: 0, left: 0, right: 'auto', bottom: 'auto', zIndex: 120, visibility: 'hidden' }
  return { style, placed: position !== null }
}
