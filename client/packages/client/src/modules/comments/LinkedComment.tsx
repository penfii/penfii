import { useEffect, useRef, useState, type RefObject } from 'react'
import { useLocation, useSearchParams } from 'react-router'

/** How long the arrived-at comment keeps its outline. */
const MARK_MS = 2400

type Read = { isSuccess: boolean; isFetching: boolean; isError: boolean; refetch: () => Promise<unknown> }

/**
 * `?comment=` (a mention's Inbox row or push) on a Ticket or a Doc: once the comments are read, that comment is brought to
 * the middle, given the focus and outlined for a moment, and the parameter is dropped, so the same link works again.
 * Returns true when the comment is not there for this person (deleted, or not one of this page's): the list says so.
 */
export function LinkedComment({ list, ids, query, scope, prepare, message, yieldToPanel = false }: {
  list: RefObject<HTMLElement | null>
  /** The ids of every comment that was read, oldest first. */
  ids: string[]
  query: Read
  /** The Ticket or Doc: what was said about one is not said about the next. */
  scope: string
  /** False while the comment at this place still has to be unfolded. */
  prepare?: (at: number) => boolean
  /** "This comment was deleted or you cannot view it." in the screen's own words. */
  message: string
  /** With a panel open the parameter is the panel's (a Ticket beside a Doc page), not this list's. */
  yieldToPanel?: boolean
}) {
  const [search, setSearch] = useSearchParams()
  const location = useLocation()
  const target = yieldToPanel && search.has('panel') ? null : search.get('comment')
  const [gone, setGone] = useState<string | null>(null)
  /** The target a fresh read was made for: a list kept from before may not have a comment written since. */
  const [readAgain, setReadAgain] = useState<string | null>(null)
  const asked = useRef<string | null>(null)
  const marked = useRef<{ element: HTMLElement; timer: number } | null>(null)
  useEffect(() => () => window.clearTimeout(marked.current?.timer), [])

  const at = target === null ? -1 : ids.indexOf(target)
  const { isSuccess, isFetching, isError, refetch } = query
  useEffect(() => {
    if (target === null) {
      asked.current = null
      setReadAgain(null)
      return undefined
    }
    const drop = () => {
      setSearch((current) => { const next = new URLSearchParams(current); next.delete('comment'); return next }, { replace: true, state: location.state })
    }
    if (at >= 0) {
      setGone(null)
      if (prepare && !prepare(at)) return undefined
      // After the page or the panel has placed its own focus.
      const frame = window.requestAnimationFrame(() => {
        const item = [...(list.current?.querySelectorAll<HTMLElement>('[data-comment-id]') ?? [])].find((node) => node.dataset.commentId === target)
        if (!item) return
        item.scrollIntoView?.({ block: 'center' })
        item.focus({ preventScroll: true })
        window.clearTimeout(marked.current?.timer)
        marked.current?.element.removeAttribute('data-linked')
        item.setAttribute('data-linked', '')
        marked.current = { element: item, timer: window.setTimeout(() => item.removeAttribute('data-linked'), MARK_MS) }
        drop()
      })
      return () => window.cancelAnimationFrame(frame)
    }
    // Nothing is said while the comments cannot be read.
    if (!isSuccess || isError || isFetching) return undefined
    if (asked.current !== target) {
      asked.current = target
      setGone(null)
      void refetch().then(() => setReadAgain(target))
      return undefined
    }
    if (readAgain !== target) return undefined
    setGone(scope)
    drop()
    return undefined
  }, [target, at, isSuccess, isError, isFetching, readAgain, refetch, scope, prepare, list, setSearch, location.state])
  return gone === scope ? <p className="hint comment-gone" role="status">{message}</p> : null
}
