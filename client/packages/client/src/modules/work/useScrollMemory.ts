import { useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigationType } from 'react-router'

const STORE = 'penfii.work.scroll'
/** Enough history entries for a working session; the oldest are dropped first. */
const KEPT = 40

type Offset = { top: number; left: number }

function readAll(): Array<[string, Offset]> {
  try {
    const value = JSON.parse(sessionStorage.getItem(STORE) ?? '[]') as unknown
    return Array.isArray(value) ? (value as Array<[string, Offset]>) : []
  } catch {
    return []
  }
}

function remember(id: string, offset: Offset) {
  try {
    const next = [[id, offset] as [string, Offset], ...readAll().filter(([key]) => key !== id)].slice(0, KEPT)
    sessionStorage.setItem(STORE, JSON.stringify(next))
  } catch {
    // Without storage Back opens at the top, as before.
  }
}

/**
 * Keeps a scroll area's offset with the history entry it belongs to (PR-10, M46): a person who leaves Work and comes back
 * with Back finds the list where they left it. Only a return (Back, Forward) restores; a link opens at the top, and nothing
 * moves while the person stays on the page (opening and closing a panel does not jump the list).
 */
export function useScrollMemory(name: string): (element: HTMLElement | null) => void {
  const [element, setElement] = useState<HTMLElement | null>(null)
  const location = useLocation()
  const type = useNavigationType()
  const id = `${name}:${location.key}`
  const mounted = useRef(false)
  useLayoutEffect(() => {
    if (!element) return
    if (!mounted.current) {
      mounted.current = true
      const saved = type === 'POP' ? readAll().find(([key]) => key === id)?.[1] : undefined
      if (saved) {
        element.scrollTop = saved.top
        element.scrollLeft = saved.left
      }
    }
    // The offset is read on scroll and written when the entry or the page is left: one write, not one per scroll event.
    let last: Offset = { top: element.scrollTop, left: element.scrollLeft }
    const onScroll = () => {
      last = { top: element.scrollTop, left: element.scrollLeft }
    }
    const leave = () => remember(id, last)
    element.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('pagehide', leave)
    return () => {
      element.removeEventListener('scroll', onScroll)
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, [id, type, element])
  return setElement
}
