import { useEffect, useState } from 'react'
import { onDisplayChanged } from '../design/display'

/**
 * The reader's text size against the default: the root font size over 16, never below 1 (PFI-146). A chart drawn in pixels
 * multiplies its sizes, spacing and label places by this, so it grows with the text the way the rem-sized text in it does;
 * at the default size it is 1 and nothing moves.
 */
export function rootScale(): number {
  if (typeof document === 'undefined') return 1
  return Math.max(1, (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16)
}

/** `rootScale`, kept current when the window changes (a text size set in the browser is seen on a resize in most engines) and
 *  when the interface text size of Settings does. */
export function useChartScale(): number {
  const [scale, setScale] = useState(rootScale)
  useEffect(() => {
    const update = () => setScale(rootScale())
    window.addEventListener('resize', update)
    const stop = onDisplayChanged(update)
    return () => {
      stop()
      window.removeEventListener('resize', update)
    }
  }, [])
  return scale
}
