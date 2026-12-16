import { useEffect, useState, type RefObject } from 'react'

/**
 * The inline size of an element, kept current. Use it only for logic CSS cannot express (choosing a list or a
 * list beside a form); sizes and spacing belong to `@container` rules. 0 until the element is measured, and where
 * ResizeObserver does not exist (a test DOM) the width stays 0 unless the caller passes `fallback`.
 */
export function useElementWidth(ref: RefObject<HTMLElement | null>, fallback = 0): number {
  const [width, setWidth] = useState(fallback)
  useEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.round(entry.contentRect.width))
    })
    observer.observe(element)
    setWidth(Math.round(element.getBoundingClientRect().width))
    return () => observer.disconnect()
  }, [ref])
  return width
}
