import { Suspense, useEffect, useState } from 'react'
import { preloadable } from '../app/preloadable'
import { isPaletteChord, OPEN_PALETTE_EVENT } from '../modules/attention/paletteTrigger'
import { withTexts } from '../i18n/withTexts'

/** Quick jump is its own chunk (with the Ticket template commands it lists): the first screen does not carry it. */
const loadPalette = withTexts(() => import('./QuickJumpPalette'), 'QuickJumpPalette')
const Palette = preloadable(loadPalette, 'QuickJumpPalette')

/**
 * Mounts Quick jump. Until a person asks for it nothing but the two ways to ask is here: the chord and the buttons' event.
 * The first ask loads the palette and opens it as soon as it is there; the chunk is also fetched when the browser is idle after
 * the first screen, so that ask is rarely waited for. From then on the palette listens itself.
 */
export function QuickJump({ workspaceId }: { workspaceId: string }) {
  const [asked, setAsked] = useState(false)

  useEffect(() => {
    if (asked) return undefined
    const ask = () => setAsked(true)
    function onKey(event: KeyboardEvent) {
      if (!isPaletteChord(event)) return
      event.preventDefault()
      setAsked(true)
    }
    document.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_PALETTE_EVENT, ask)
    // Fetched once the first screen is drawn and the browser has nothing else to do; a load that fails here is tried again by the ask.
    const warm = () => void Palette.preload().catch(() => undefined)
    // Safari has no `requestIdleCallback`: a timer stands in for it.
    const idle = typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback(warm) : window.setTimeout(warm, 2000)
    const idleIsCallback = typeof window.requestIdleCallback === 'function'
    return () => {
      document.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_PALETTE_EVENT, ask)
      if (idleIsCallback) window.cancelIdleCallback(idle)
      else window.clearTimeout(idle)
    }
  }, [asked])

  if (!asked) return null
  return (
    <Suspense fallback={null}>
      <Palette workspaceId={workspaceId} startOpen />
    </Suspense>
  )
}
