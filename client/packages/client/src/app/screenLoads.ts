import { useEffect, useSyncExternalStore, type MouseEvent } from 'react'
import { useLocation } from 'react-router'
import type { NavArea } from '../shell/navAreas'

/**
 * What a person is told while the code of the next screen is still on its way. The router keeps the old screen (and the
 * old address) until the new one can be drawn, so on a slow link a click changed nothing for seconds.
 */
let loading = 0
/** The area a click on the navigation asked for. It is painted only once that click turned out to need a download. */
let asked: { area: NavArea; waited: boolean } | null = null
const listeners = new Set<() => void>()
/** Never at once: a load starts while React renders the screen that needs it. */
const tell = () => queueMicrotask(() => listeners.forEach((fn) => fn()))
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }

/** The loader of a screen, counted while it is under way. */
export function tracked<M>(load: () => Promise<M>): () => Promise<M> {
  return () => {
    loading += 1
    if (asked) asked.waited = true
    tell()
    return load().finally(() => { loading -= 1; tell() })
  }
}

export function useScreenLoading(): boolean {
  return useSyncExternalStore(subscribe, () => loading > 0)
}

/** The area the navigation marks: the one just asked for while its screen is on the way, otherwise the one shown. */
export function useNavMark(shown: NavArea): { marked: NavArea; ask: (area: NavArea, event: MouseEvent) => void } {
  const waiting = useSyncExternalStore(subscribe, () => (asked?.waited ? asked.area : null))
  const { key } = useLocation()
  // The navigation arrived (or went elsewhere): the address speaks for itself again.
  useEffect(() => {
    asked = null
    tell()
  }, [key])
  return {
    marked: waiting ?? shown,
    ask(area, event) {
      // A modified click opens somewhere else.
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      asked = area === shown ? null : { area, waited: false }
      tell()
    },
  }
}
