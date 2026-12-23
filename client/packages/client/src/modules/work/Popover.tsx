import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useDismiss } from '../../design/ui'
import { Sheet } from '../../design/Sheet'
import { useIsMobile } from '../../design/useIsMobile'

/**
 * A small panel that opens under its button. It closes on an outside click or Escape and hands
 * focus back to the button, so keyboard users never get lost in the Board toolbar. On a phone the
 * panel is a bottom `Sheet` instead, which brings its own backdrop, Escape, focus and scroll rules.
 */
export function Popover({
  label,
  icon,
  iconOnly = false,
  badge,
  align = 'start',
  wide = false,
  truncate = false,
  float = false,
  clearOf,
  className,
  name,
  children,
}: {
  label: string
  /** The trigger's accessible name when the label alone does not say what it is (it must contain the label). */
  name?: string
  /** Shown before the label; with `iconOnly` it replaces it visually and `label` stays the accessible name. */
  icon?: ReactNode
  iconOnly?: boolean
  /** Replaces the default button look, for a trigger that sits inside a row or a cell. */
  className?: string
  badge?: ReactNode
  align?: 'start' | 'end'
  wide?: boolean
  /** The label stays on one line and ends in an ellipsis when its button has no more room (the button must be allowed to shrink). */
  truncate?: boolean
  /** Laid out against the window wherever it is used, for a trigger that can sit in a row that clips or at the window's edge. */
  float?: boolean
  /** A selector for a bar at the foot of the column this sits in (the message composer): the panel stays clear of it, and
   * opens above its button when the room below, down to that bar, is smaller than the room above. */
  clearOf?: string
  children: (close: () => void) => ReactNode
}) {
  const mobile = useIsMobile()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [flip, setFlip] = useState(false)
  const [above, setAbove] = useState(false)
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null)
  const close = useCallback(() => setOpen(false), [])
  // A choice made in the panel closes it and removes the button that had the focus: the focus goes back to the trigger,
  // as it does on Escape, instead of falling out of the page.
  const wasOpen = useRef(false)
  useEffect(() => {
    const closed = wasOpen.current && !open
    wasOpen.current = open
    if (closed && (document.activeElement === null || document.activeElement === document.body)) button.current?.focus()
  }, [open])
  // In a row that scrolls (`data-pop-float`, the Board toolbar) the panel cannot hang below its button: the row would clip it.
  // It is laid out against the window instead and follows its button while the row scrolls or the window changes.
  const floating = open && !mobile && (float || ref.current?.closest('[data-pop-float]') != null)
  // A panel that would leave the window on the right opens towards the left instead.
  useLayoutEffect(() => {
    if (!open || floating) {
      setFlip(false)
      return
    }
    const box = panelRef.current?.getBoundingClientRect()
    if (box && box.right > window.innerWidth - 4) setFlip(true)
  }, [open, floating])
  useLayoutEffect(() => {
    if (!floating) {
      setPlace(null)
      return
    }
    const reposition = () => {
      const anchor = button.current?.getBoundingClientRect()
      const panel = panelRef.current?.getBoundingClientRect()
      if (!anchor || !panel) return
      const left = Math.max(4, Math.min(align === 'end' ? anchor.right - panel.width : anchor.left, window.innerWidth - panel.width - 4))
      const below = anchor.bottom + 4
      const top = below + panel.height > window.innerHeight - 4 && anchor.top - panel.height - 4 >= 4 ? anchor.top - panel.height - 4 : below
      setPlace((now) => (now && now.top === top && now.left === left ? now : { top, left }))
    }
    reposition()
    window.addEventListener('resize', reposition)
    document.addEventListener('scroll', reposition, true)
    return () => {
      window.removeEventListener('resize', reposition)
      document.removeEventListener('scroll', reposition, true)
    }
  }, [floating, align])
  // Whatever way it hangs (below its button, or against the window), the panel never goes below the window: where it would,
  // its height is limited to the room left and it scrolls inside itself. The limit is measured against the panel's own
  // natural limit each time, and the scroll it had is kept.
  useLayoutEffect(() => {
    const box = panelRef.current
    if (!open || mobile || !box) return
    const fit = () => {
      const { scrollTop } = box
      box.style.maxHeight = ''
      const anchor = button.current?.getBoundingClientRect()
      const bar = clearOf ? ref.current?.closest('.column, .thread-column')?.querySelector(clearOf)?.getBoundingClientRect() : undefined
      // The lowest the panel may reach: the window's foot, or the top of the bar standing at the foot of the column.
      const floor = bar && anchor && bar.top > anchor.bottom ? Math.min(window.innerHeight, bar.top) : window.innerHeight
      if (anchor && !floating && clearOf) {
        const natural = box.offsetHeight
        const below = floor - anchor.bottom - 12
        // The list the button is in clips what goes above it, under the header of the column.
        const ceiling = Math.max(0, ref.current?.closest('.scroller')?.getBoundingClientRect().top ?? 0)
        const over = anchor.top - ceiling - 12
        const up = natural > below && over > below
        setAbove((now) => (now === up ? now : up))
        const room = up ? over : below
        if (natural > room) box.style.maxHeight = `${String(Math.max(96, room))}px`
        box.scrollTop = scrollTop
        return
      }
      const top = box.getBoundingClientRect().top
      const room = floor - top - 8
      if (box.offsetHeight > room) box.style.maxHeight = `${String(Math.max(96, room))}px`
      box.scrollTop = scrollTop
    }
    fit()
    // Content that arrives or grows after the panel opened (a list that loads) is fitted too, in the next frame: fitting changes
    // the size of the box being observed, and doing that inside the observer's own callback is a loop the browser reports as
    // an error ("ResizeObserver loop completed with undelivered notifications", seen in WebKit).
    let frame = 0
    const refit = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        fit()
      })
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(refit)
    observer?.observe(box)
    window.addEventListener('resize', fit)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', fit)
    }
  }, [open, mobile, floating, place, clearOf, above])
  const floatStyle: CSSProperties | undefined = floating ? { position: 'fixed', top: place?.top ?? 0, left: place?.left ?? 0, right: 'auto', visibility: place ? undefined : 'hidden' } : undefined
  useDismiss(open && !mobile, close, ref)

  useEffect(() => {
    if (!open || mobile) return
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      button.current?.focus()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, mobile])

  return (
    <div className="pop" ref={ref}>
      <button ref={button} type="button" className={className ?? 'btn btn-secondary pop-trigger'} aria-haspopup="dialog" aria-expanded={open} aria-label={name ?? (iconOnly ? label : undefined)} title={iconOnly ? label : undefined} onClick={() => setOpen((value) => !value)}>
        {icon}
        {iconOnly ? null : truncate ? <span className="pop-label" data-fit>{label}</span> : label}
        {badge}
      </button>
      {open && mobile ? (
        <Sheet open title={name ?? label} onClose={() => { close(); button.current?.focus() }}>
          {children(close)}
        </Sheet>
      ) : null}
      {open && !mobile ? (
        <div ref={panelRef} style={floatStyle} className={['pop-panel', !floating && (align === 'end' || flip) ? 'align-end' : '', !floating && above ? 'above' : '', wide ? 'wide' : ''].filter(Boolean).join(' ')} role="dialog" aria-label={label}>
          {children(close)}
        </div>
      ) : null}
    </div>
  )
}
