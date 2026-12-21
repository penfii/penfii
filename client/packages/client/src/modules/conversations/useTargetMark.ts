import { useEffect, useState, type RefObject } from 'react'

/** How long the mark of a message a link opened stays before it is taken away (PFI-177). */
export const TARGET_MARK_MS = 1500

/**
 * The mark of a message a link opened lasts 1.5 s from when the person can see it: the row is in view, the page is visible and
 * the window has the focus. A tab that is not looked at starts the count on return. The mark ends with its CSS animation
 * (`animationend`); with reduced motion there is no animation, and a timer takes the colour away instead.
 */
export function useTargetMark(ref: RefObject<HTMLElement | null>, targeted: boolean): { marked: boolean; onAnimationEnd: () => void } {
  const [marked, setMarked] = useState(false)
  const [done, setDone] = useState(false)
  useEffect(() => {
    setMarked(false)
    setDone(false)
  }, [targeted])
  useEffect(() => {
    const node = ref.current
    if (!targeted || done || marked || !node) return
    let inView = false
    const ready = () => inView && document.visibilityState === 'visible' && document.hasFocus()
    const check = () => { if (ready()) setMarked(true) }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      inView = entries.some((entry) => entry.isIntersecting)
      check()
    })
    if (observer) observer.observe(node)
    else inView = true
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    check()
    return () => {
      observer?.disconnect()
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
    }
  }, [ref, targeted, done, marked])
  useEffect(() => {
    if (!marked || typeof matchMedia !== 'function' || !matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const timer = window.setTimeout(() => setDone(true), TARGET_MARK_MS)
    return () => window.clearTimeout(timer)
  }, [marked])
  return { marked: targeted && marked && !done, onAnimationEnd: () => setDone(true) }
}
