import { useEffect, useRef, useState, type ReactNode } from 'react'

/**
 * The box a chart drawn in pixels sits in (PFI-146): when the room is too small for it, the chart is not shrunk (its text would
 * fall under the size the reader set) but scrolls inside this box, never the page. While it scrolls it can be focused and named,
 * so the keyboard can move it; it is a plain block while everything fits.
 */
export function ChartScroll({ label, children }: { label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [scrolls, setScrolls] = useState(false)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => setScrolls(el.scrollWidth > el.clientWidth + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    for (const child of Array.from(el.children)) observer.observe(child)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={box} className="chart-scroll" {...(scrolls ? { role: 'region', tabIndex: 0, 'aria-label': label } : {})}>
      {children}
    </div>
  )
}
