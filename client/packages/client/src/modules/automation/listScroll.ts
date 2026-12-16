import { useEffect, useRef } from 'react'

const positions = new Map<string, number>()
const MAX_REMEMBERED = 50

/**
 * Remembers how far the page that holds `anchor` was scrolled under `key` (a screen and its filters), and puts it back once `ready`
 * (the rows are on screen). Going back from a rule to the list, or from a rule to the run log, returns to the same place.
 * A key not seen before starts at the top.
 */
export function useRememberedScroll(key: string, ready: boolean) {
  const anchor = useRef<HTMLDivElement | null>(null)
  const restored = useRef<string | null>(null)
  useEffect(() => {
    const scroller = anchor.current?.closest<HTMLElement>('.page-scroll')
    if (!scroller) return undefined
    const onScroll = () => {
      positions.set(key, scroller.scrollTop)
      if (positions.size > MAX_REMEMBERED) positions.delete(positions.keys().next().value as string)
    }
    scroller.addEventListener('scroll', onScroll)
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [key])
  useEffect(() => {
    if (!ready || restored.current === key) return
    restored.current = key
    const scroller = anchor.current?.closest<HTMLElement>('.page-scroll')
    if (scroller) scroller.scrollTop = positions.get(key) ?? 0
  }, [key, ready])
  return anchor
}
