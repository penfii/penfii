import { useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'

/** Keys that open a select's list: what is picked in the open list is a choice. */
const opensList = (event: KeyboardEvent) => (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) || event.key === ' ' || event.key === 'F4'
/**
 * Keys after which a change is not a browse: moving away, and Enter, which picks from an open list. Firefox sends the open
 * list's keys to the select (ArrowDown, ArrowDown, Enter, then the change), so a change that follows Enter is a pick.
 */
const choosing = new Set(['Tab', 'Shift', 'Enter'])

/**
 * Props for a native select whose change is saved at once (a property, a role, a folder). A closed select changes its
 * value on every arrow key and on type-ahead (Firefox, Chrome on Windows), so saving each change saved every value the
 * person browsed past: each one recorded, notified, able to start automation (X2-08).
 *
 * A value reached that way is shown and saved once, when the person presses Enter or leaves the select; Escape puts the
 * saved value back. A value picked from the open list (with the mouse, or after opening it with Alt+Down, Space or F4) is a
 * choice and is saved at once. `pending` is true while a browsed value is shown and not saved, so the screen can say it.
 *
 * `busy` is whether the caller's save is running (it is `undefined` for a caller that does not say). The value just chosen
 * stays shown while it runs, and only a refusal, which ends it with the saved value unchanged, puts the saved one back (SEL-2).
 */
export function useChosenSelect(value: string, save: (value: string) => void | Promise<unknown>, busy?: boolean) {
  /** A value browsed to with the keyboard and not saved yet. */
  const [browsed, setBrowsed] = useState<string | null>(null)
  const keyed = useRef(false)
  /** The value chosen and handed to `save`, with the saved value it replaced, while that save is running. */
  const [chosen, setChosen] = useState<{ to: string; from: string; sawBusy: boolean; graced: boolean; promise: boolean; released: boolean } | null>(null)
  // Whether the chosen value is still held is worked out while rendering, not in an effect after it: the caller shows the
  // refusal (or the new saved value) in the render where `busy` ends, and the select must go back in that same render, never
  // one update later with the refused value next to its refusal. A pending change of state made here is applied before
  // anything is shown.
  // A save can start and end between two renders (a mutation whose pending state is never rendered), so `busy` is not always
  // seen: the hold also ends once one timer tick has passed since the choice (`graced`). The caller's own state changes are
  // scheduled on timers too, in order, so they land in the same update as this one.
  // A save that hands back its promise says exactly when it ends: the hold ends then, in the task of the caller's own state
  // changes, which a busy flag can only approximate.
  const settled = chosen !== null && (chosen.promise ? chosen.released : !busy && (chosen.sawBusy || chosen.graced || value !== chosen.from))
  if (settled) setChosen(null)
  else if (chosen !== null && !chosen.promise && busy && !chosen.sawBusy) setChosen({ ...chosen, sawBusy: true })
  const held = settled ? null : chosen
  const choose = (next: string) => {
    if (busy === undefined) {
      void save(next)
      return
    }
    const from = value
    const mine = (current: typeof chosen) => current !== null && current.to === next && current.from === from
    setChosen({ to: next, from, sawBusy: false, graced: false, promise: false, released: false })
    const result = save(next)
    if (result && typeof result.then === 'function') {
      const release = () => setChosen((current) => (mine(current) ? { ...current!, released: true } : current))
      setChosen((current) => (mine(current) ? { ...current!, promise: true } : current))
      void result.then(release, release)
      return
    }
    window.setTimeout(() => setChosen((current) => (mine(current) ? { ...current!, graced: true } : current)), 0)
  }
  /**
   * Whether the list is open, as far as the page can tell: after Space, Alt+arrow, F4 or a press, until a change, Enter,
   * Escape, Tab or leaving it. Firefox sends the Escape that closes the list to the select; it must not close the panel
   * around it. (Chromium sends the open list's keys to no one, so after a list it closed this way the next Escape on the
   * select only clears this.)
   */
  const listOpen = useRef(false)

  function commit() {
    const next = browsed
    setBrowsed(null)
    if (next !== null && next !== value) choose(next)
  }

  const props = {
    value: browsed ?? held?.to ?? value,
    onKeyDown: (event: KeyboardEvent<HTMLSelectElement>) => {
      if (event.key === 'Enter' && browsed !== null) {
        event.preventDefault()
        commit()
        return
      }
      if (event.key === 'Escape' && browsed !== null) {
        // The browse is undone; the panel or dialog around the select does not close on this Escape.
        event.preventDefault()
        listOpen.current = false
        setBrowsed(null)
        return
      }
      if (event.key === 'Escape' && listOpen.current) {
        // It closes the list (the browser does that); the panel around stays open.
        event.stopPropagation()
        listOpen.current = false
        return
      }
      if (opensList(event)) listOpen.current = true
      else if (event.key === 'Enter' || event.key === 'Tab') listOpen.current = false
      keyed.current = !choosing.has(event.key) && !opensList(event)
    },
    // WebKit sends no input/change event when a key moves the select to the value it last sent one for, after the page set
    // the saved value back (Escape): the select would show a value the page was never told about. The key's result is read.
    onKeyUp: (event: KeyboardEvent<HTMLSelectElement>) => {
      const shown = event.currentTarget.value
      if (keyed.current && shown !== (browsed ?? held?.to ?? value)) setBrowsed(shown)
    },
    onPointerDown: () => {
      keyed.current = false
      listOpen.current = true
    },
    onChange: (event: ChangeEvent<HTMLSelectElement>) => {
      const next = event.target.value
      listOpen.current = false
      if (keyed.current) {
        setBrowsed(next)
        return
      }
      setBrowsed(null)
      if (next !== value) choose(next)
    },
    onBlur: () => {
      keyed.current = false
      listOpen.current = false
      commit()
    },
  }
  return { props, pending: browsed !== null && browsed !== value }
}
