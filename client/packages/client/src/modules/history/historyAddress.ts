import { useCallback, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { COMPARE_PARAM as COMPARE, dropHistory, HISTORY_PARAM as HISTORY } from '../../ui/historyParams'

/**
 * A history window in the address (PFI-346): `history` is the chosen record (`current` for the saved text) and `compare`
 * what it is compared with. Opening adds one step to the browser's history and choosing replaces it, so one Back closes it.
 */
type Opened = { historyOpened?: true; historyLinked?: true } | null

/**
 * A page that was opened on a history link (a new tab, a typed address) has no step of the window to go back over, so
 * Back would leave Penfii. Before the router reads the address: the page without the window takes this entry and the
 * window is pushed onto it, once. A reload, or Forward, brings an entry that has its state and is left alone.
 */
export function stepBeforeLinkedHistory(history: History = window.history, address: string = window.location.href) {
  if (history.state !== null) return
  const linked = new URL(address)
  if (!linked.searchParams.has(HISTORY)) return
  const without = new URL(linked)
  dropHistory(without.searchParams)
  // The router's own shape of an entry: its key, its place in the stack and the state given to it.
  history.replaceState({ usr: null, key: 'default', idx: 0 }, '', without)
  history.pushState({ usr: { historyOpened: true, historyLinked: true }, key: 'linked', idx: 1 }, '', linked)
}

export function useHistoryAddress() {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const opened = (location.state as Opened)?.historyOpened === true
  const open = useCallback((record = 'current') => {
    setParams((current) => {
      const next = new URLSearchParams(current)
      dropHistory(next)
      next.set(HISTORY, record)
      return next
    }, { state: { ...(location.state as object | null), historyOpened: true }, preventScrollReset: true })
  }, [setParams, location.state])
  const select = useCallback((record: string, compare: string | null) => {
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.set(HISTORY, record)
      if (compare === null) next.delete(COMPARE)
      else next.set(COMPARE, compare)
      return next
    }, { replace: true, state: location.state, preventScrollReset: true })
  }, [setParams, location.state])
  // `close` is also called late (by the answer of a restore) and twice (a double click): it acts once, and only while
  // the window is still in the address, or the step back would leave the page.
  const shown = params.has(HISTORY)
  const latest = useRef({ shown, opened, closing: false })
  useLayoutEffect(() => {
    latest.current = { shown, opened, closing: false }
  }, [shown, opened])
  const close = useCallback(() => {
    const { shown, opened, closing } = latest.current
    if (!shown || closing) return
    latest.current.closing = true
    // Opened here: the step that was added is taken back. Opened by a link: there is none to take.
    if (opened) return void navigate(-1)
    setParams((current) => {
      const next = new URLSearchParams(current)
      dropHistory(next)
      return next
    }, { replace: true, preventScrollReset: true })
  }, [navigate, setParams])
  const linked = !opened || (location.state as Opened)?.historyLinked === true
  return { record: params.get(HISTORY), compare: params.get(COMPARE), linked, open, select, close }
}
