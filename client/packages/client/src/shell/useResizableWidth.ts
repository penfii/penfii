import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import type { PaneControls } from './ResizeHandle'
import { onLayoutPrefsChanged } from './layoutPrefs'
import { clampWidth, clearStoredWidth, dragSample, isSecondPress, readStoredWidth, writeStoredWidth } from './paneWidth'

/** Every pane that uses this hook stores its width under this prefix (responsive contract §4); the shell's older keys stay. */
export const PANE_KEY_PREFIX = 'penfii.pane.'

export type ResizableWidthOptions = {
  /** Short name of the pane: the stored key is `penfii.pane.<name>`. */
  name: string
  /** Narrowest width in CSS px; a drag below it closes the pane when `onClose` is given, otherwise stops there. */
  min: number
  /** Widest width the person may choose, in CSS px. */
  max: number
  /** Width until the person chooses one, and after a reset (double press). */
  fallback: number
  /**
   * The most the window leaves for the pane now (CSS px), read on every resize and given the width it is asked about (the
   * shell's room depends on it: a wide pane folds the nav away). The shown width is the wish clamped to it, so a smaller
   * window narrows the pane and a larger one gives the wish back. Default: half the window. A new function (a change of what
   * the room depends on) applies it again.
   */
  room?: (width: number) => number
  /** Called when a drag passes below `min`: the pane is put away and the width from before the drag is kept. */
  onClose?: () => void
}

/** What the shell's own panes need beyond a side panel (`usePaneWidth`); a side panel leaves them out. */
export type ShellPaneOptions = {
  /** The key the width was stored under before `penfii.pane.<name>`, kept so nobody loses the width they set. */
  storageKey?: string
  /**
   * The room may be smaller than `min`: the pane then shows the room's width (at least 120 px, see `clampWidth`) rather than
   * pushing the page aside. Without it a side panel never goes below `min`.
   */
  narrowerThanMin?: boolean
  /** While the person has not chosen a width (nothing stored, or a reset), the width shown instead (given `fallback`). */
  fitDefault?: (width: number) => number
  /** Narrowest width shown, when a drag may go below it on its way to closing (`min`). A smaller stored width is kept. */
  showMin?: number
  /** Told the width the person is setting (drag or keys) before it is shown, so the page can keep the handle in view. */
  onUserResize?: (width: number) => void
}

const defaultRoom = () => Math.round(window.innerWidth / 2)

/**
 * The width of a resizable pane (responsive contract §4): side panels (`ResizablePanel`) and, through `usePaneWidth`, the
 * shell's nav, thread and Ticket panel. The stored value is the person's wish, under `penfii.pane.<name>`; the shown width is
 * that wish clamped to `max` and to the room. A clamped width is never written back, so the wish returns when the window
 * grows. A missing, invalid or too small stored value means the fallback; when the storage fails, the wish is kept in memory.
 * A second press on the handle within half a second resets to the fallback. A drag the browser ends (pointer cancelled,
 * window left) keeps and stores the width shown. Returns {@link PaneControls} for `ResizeHandle`, plus `reset`.
 */
export function useResizableWidth({
  name,
  min,
  max,
  fallback,
  room = defaultRoom,
  onClose,
  storageKey,
  narrowerThanMin = false,
  fitDefault,
  onUserResize,
  showMin = min,
}: ResizableWidthOptions & ShellPaneOptions): PaneControls & { reset: () => void; unset: boolean } {
  const key = storageKey ?? PANE_KEY_PREFIX + name
  const wish = useRef(Math.min(readStoredWidth(key, fallback, min), Math.max(max, min)))
  // False while the pane keeps its default: nothing stored, or the default itself (earlier versions stored it on a reset).
  const chosen = useRef(wish.current !== fallback)
  // The same, for what is drawn: the person's first choice may show the width already on screen.
  const [unset, setUnset] = useState(!chosen.current)
  const markChosen = useCallback((value: boolean) => {
    chosen.current = value
    setUnset(!value)
  }, [])
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onUserResizeRef = useRef(onUserResize)
  onUserResizeRef.current = onUserResize
  const lastPress = useRef(Number.NEGATIVE_INFINITY)
  const activeDrag = useRef<(() => void) | null>(null)

  const bound = useCallback((value: number) => {
    const limit = Math.min(max, room(value))
    return narrowerThanMin ? limit : Math.max(min, limit)
  }, [min, max, room, narrowerThanMin])
  /** The width the pane shows for `value` now; while the default is kept, also fitted. */
  const shown = useCallback((value: number) => {
    const wanted = !chosen.current && fitDefault ? fitDefault(value) : value
    return clampWidth(Math.max(wanted, showMin), min, bound(value))
  }, [min, bound, fitDefault, showMin])
  const widest = () => clampWidth(1_000_000, min, bound(1_000_000))
  const [width, setWidth] = useState(() => shown(wish.current))

  useEffect(() => {
    const apply = () => setWidth(shown(wish.current))
    apply()
    window.addEventListener('resize', apply)
    return () => window.removeEventListener('resize', apply)
  }, [shown])
  useEffect(() => () => activeDrag.current?.(), [])
  // "Reset the layout" (settings, PFI-155) clears or restores the stored width: the pane takes it again at once.
  useEffect(() => onLayoutPrefsChanged(() => {
    activeDrag.current?.()
    wish.current = Math.min(readStoredWidth(key, fallback, min), Math.max(max, min))
    markChosen(wish.current !== fallback)
    setWidth(shown(wish.current))
  }), [key, fallback, min, max, shown, markChosen])

  /** The person set `value`: it becomes the wish, and is shown as `display` (what the drag reached) or clamped. */
  const choose = (value: number, store: boolean, display = shown(value)) => {
    markChosen(true)
    wish.current = value
    onUserResizeRef.current?.(value)
    setWidth(display)
    if (store) writeStoredWidth(key, value)
  }

  function reset() {
    activeDrag.current?.()
    clearStoredWidth(key)
    markChosen(false)
    wish.current = fallback
    setWidth(shown(fallback))
  }

  function beginDrag(event: ReactPointerEvent<HTMLElement>, direction: 1 | -1) {
    event.preventDefault()
    const doubled = isSecondPress(lastPress.current, event.timeStamp)
    lastPress.current = event.timeStamp
    activeDrag.current?.()
    if (doubled) {
      reset()
      return
    }
    const startX = event.clientX
    const pointerId = event.pointerId
    // From the width on screen, so the edge follows the pointer even where the stored or default width is cut down.
    const startWidth = shown(wish.current)
    const before = { wish: wish.current, chosen: chosen.current }
    // A press without a move (a click, the first press of a double click) changes and stores nothing.
    let moved = false
    let finished = false
    const cleanup = () => {
      if (finished) return
      finished = true
      document.body.classList.remove('is-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
      if (activeDrag.current === cleanup) activeDrag.current = null
    }
    // With `onClose`, crossing the floor puts the pane away; without it the pane stops at `min`.
    const step = (pointer: PointerEvent, store: boolean) => {
      if (pointer.pointerId !== pointerId) return
      if (!moved && pointer.clientX === startX) {
        if (store) cleanup()
        return
      }
      moved = true
      const next = dragSample(startWidth, (pointer.clientX - startX) * direction, min, widest())
      if (next.close && onCloseRef.current) {
        wish.current = before.wish
        markChosen(before.chosen)
        setWidth(shown(before.wish))
        cleanup()
        onCloseRef.current()
        return
      }
      const reached = clampWidth(Math.max(next.close ? min : next.width, showMin), min, bound(next.width))
      choose(reached, store, reached)
      if (store) cleanup()
    }
    const move = (pointer: PointerEvent) => step(pointer, false)
    const finish = (pointer: PointerEvent) => step(pointer, true)
    const cancel = () => {
      if (moved) {
        const kept = shown(wish.current)
        wish.current = kept
        setWidth(kept)
        writeStoredWidth(key, kept)
      }
      cleanup()
    }
    document.body.classList.add('is-resizing')
    activeDrag.current = cleanup
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
  }

  /** Keyboard: `delta` px wider (negative: narrower), inside the limits, stored. Never closes the pane. */
  function nudge(delta: number) {
    const from = shown(wish.current)
    chosen.current = true
    const next = shown(from + delta)
    choose(next, true, next)
  }

  return { width, min: Math.min(showMin, widest()), max: widest(), beginDrag, nudge, reset, unset }
}
