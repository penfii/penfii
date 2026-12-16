import { useCallback, useEffect, useRef } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { FULL_SCREEN_PARAM } from '../../shell/fullScreen'

type EnteredState = { fullScreenEntered?: boolean } | null

/**
 * Full screen for a Project's Table: `?full=1` in the address, so a reload or a shared link keeps it and Back leaves it.
 * Entering adds a history entry; Escape steps back over it (or, for an address opened with `full=1`, rewrites the address),
 * unless something above the Table (a dialog, the Ticket panel, an open menu) is what Escape is for. When full screen ends,
 * focus goes back to the toggle. A layout without full screen (the Board, a phone) drops the parameter.
 */
export function useWorkFullScreen(offered: boolean, settled: boolean) {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const asked = params.get(FULL_SCREEN_PARAM) === '1'
  const on = offered && asked
  const toggle = useRef<HTMLButtonElement>(null)
  const entered = Boolean((location.state as EnteredState)?.fullScreenEntered)

  const leave = useCallback(() => {
    if (entered) {
      void navigate(-1)
      return
    }
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.delete(FULL_SCREEN_PARAM)
      return next
    }, { replace: true })
  }, [entered, navigate, setParams])

  const enter = useCallback(() => {
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.set(FULL_SCREEN_PARAM, '1')
      return next
    }, { state: { fullScreenEntered: true } satisfies EnteredState })
  }, [setParams])

  const panelOpen = params.has('panel')
  useEffect(() => {
    if (!on || panelOpen) return
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // Escape that belongs to an open dialog, or to a menu, list or field it was pressed in, is theirs.
      if (document.querySelector('dialog[open]')) return
      if (event.target instanceof Element && event.target.closest('[role="menu"], [role="listbox"], [role="combobox"], [aria-expanded="true"], input, textarea, select')) return
      event.preventDefault()
      leave()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [on, panelOpen, leave])

  // Asked for where it is not offered: the address forgets it, so the frame comes back. Not before the View is known: until
  // the saved Views load, a Table View still reads as the default layout.
  useEffect(() => {
    if (asked && !offered && settled) {
      setParams((current) => {
        const next = new URLSearchParams(current)
        next.delete(FULL_SCREEN_PARAM)
        return next
      }, { replace: true })
    }
  }, [asked, offered, settled, setParams])

  const wasOn = useRef(on)
  useEffect(() => {
    if (wasOn.current && !on) toggle.current?.focus()
    wasOn.current = on
  }, [on])

  return { on, toggle, set: (next: boolean) => (next ? enter() : leave()) }
}
