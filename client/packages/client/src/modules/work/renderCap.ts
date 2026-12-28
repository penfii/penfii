import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from 'react'
import { useLocation, useNavigationType } from 'react-router'

/**
 * How much of a long list is drawn (PFI-228). Nothing is asked of the server: every Ticket is already here, and a list
 * draws its first ones and more on request. What is drawn of a list is always its first `cap` entries, so a place worked
 * out from the drawn rows is a place in the whole list.
 */

export const CAP_BOARD = 50
export const CAP_GROUP = 50
export const CAP_ONE_LIST = 200
export const CAP_STEP = 100

const STORE = 'penfii.work.caps'
const KEPT = 40

type Saved = { resetKey: string; caps: Record<string, number> }

function readAll(): Array<[string, Saved]> {
  try {
    const value = JSON.parse(sessionStorage.getItem(STORE) ?? '[]') as unknown
    return Array.isArray(value) ? (value as Array<[string, Saved]>) : []
  } catch {
    return []
  }
}

function remember(id: string, saved: Saved) {
  try {
    sessionStorage.setItem(STORE, JSON.stringify([[id, saved], ...readAll().filter(([key]) => key !== id)].slice(0, KEPT)))
  } catch {
    // Without storage Back shows the first ones again.
  }
}

/** The first `cap` Tickets of a list, and the place of the one further down that must be on screen all the same. */
export function cut(ids: readonly string[], cap: number, must: ReadonlyArray<string | null | undefined>): { shown: number; pinned: number | null } {
  const shown = Math.min(cap, ids.length)
  for (const id of must) {
    const at = id ? ids.indexOf(id) : -1
    if (at >= shown) return { shown, pinned: at }
  }
  return { shown, pinned: null }
}

/**
 * The caps of one layout's lists. They stay while the screen does (opening a panel adds a history entry but keeps the
 * screen), come back with Back or a reload before the scroll place is applied, and start over when `resetKey` (the filter,
 * grouping and sorting) changes.
 */
export function useRenderCaps(name: string, resetKey: string) {
  const location = useLocation()
  const type = useNavigationType()
  const id = `${name}:${location.key}`
  const [state, setState] = useState<Saved>(() => (type === 'POP' ? readAll().find(([key]) => key === id)?.[1] : undefined) ?? { resetKey, caps: {} })
  if (state.resetKey !== resetKey) setState({ resetKey, caps: {} })

  const latest = useRef(state)
  useLayoutEffect(() => {
    latest.current = state
  })
  useEffect(() => {
    const leave = () => remember(id, latest.current)
    window.addEventListener('pagehide', leave)
    return () => {
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, [id])

  const set = useCallback((list: string, count: number) => setState((current) => ({ ...current, caps: { ...current.caps, [list]: count } })), [])

  // "Show up to here" draws in steps of CAP_STEP, one a frame, so the screen does not stop.
  const [reveal, setReveal] = useState<{ list: string; from: number; to: number } | null>(null)
  useEffect(() => {
    if (!reveal) return
    const at = state.caps[reveal.list] ?? reveal.from
    if (at >= reveal.to) {
      setReveal(null)
      return
    }
    const frame = requestAnimationFrame(() => set(reveal.list, Math.min(at + CAP_STEP, reveal.to)))
    return () => cancelAnimationFrame(frame)
  }, [reveal, state, set])

  // The Ticket to put the focus on once it is drawn.
  const wanted = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (wanted.current === null || reveal) return
    const row = document.querySelector<HTMLElement>(`[data-ticket-id="${wanted.current}"]:not([data-pinned] *)`)
    if (!row) return
    wanted.current = null
    ;(row.querySelector<HTMLElement>('.ticket-card-open, .list-row-open, .table-open') ?? row).focus()
  })

  const [focused, setFocused] = useState<string | null>(null)
  const onFocus = useCallback((event: FocusEvent) => {
    setFocused((event.target as HTMLElement).closest<HTMLElement>('[data-ticket-id]')?.dataset.ticketId ?? null)
  }, [])

  return {
    capOf: (list: string, first: number) => state.caps[list] ?? first,
    /** The person asked for more: the first of the new ones takes the focus. */
    more(list: string, first: number, ids: readonly string[]) {
      const cap = state.caps[list] ?? first
      wanted.current = ids[cap] ?? null
      set(list, cap + CAP_STEP)
    },
    /** The end of the list came into view: the same, without moving the focus. */
    grow(list: string, first: number) {
      set(list, (state.caps[list] ?? first) + CAP_STEP)
    },
    upTo(list: string, first: number, ids: readonly string[], at: number) {
      wanted.current = ids[at] ?? null
      setReveal({ list, from: state.caps[list] ?? first, to: at + 1 })
    },
    set,
    focused,
    onFocus,
  }
}

export type RenderCaps = ReturnType<typeof useRenderCaps>
