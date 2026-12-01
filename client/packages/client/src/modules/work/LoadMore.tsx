import { useEffect, useRef, useState } from 'react'
import { Button } from '../../design/ui'

/** `text` once it has stopped changing for `delay` ms: a search box asks the server once per pause, not per key. */
export function useSettledText(text: string, delay = 250): string {
  const [settled, setSettled] = useState(text)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), delay)
    return () => clearTimeout(timer)
  }, [text, delay])
  return settled
}

type PagedList = {
  hasNextPage: boolean
  isFetchingNextPage: boolean
  isFetchNextPageError: boolean
  fetchNextPage: () => Promise<unknown>
}

/**
 * The end of a list that the server hands out a page at a time (the archive, the trash): how much is shown, a button
 * for the next page, and the same page loaded on its own once the end scrolls into view. A failed page says so and
 * offers a retry; what was loaded stays.
 */
export function LoadMore({ list, labels }: { list: PagedList; labels: { more: string; loading: string; error: string; retry: string } }) {
  const end = useRef<HTMLDivElement>(null)
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = list
  useEffect(() => {
    const element = end.current
    if (!element || !hasNextPage || isFetchNextPageError || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && !isFetchingNextPage) void fetchNextPage()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage])
  if (isFetchNextPageError) {
    return (
      <div className="load-more" ref={end}>
        <p className="board-error" role="alert">{labels.error}</p>
        <Button type="button" variant="secondary" onClick={() => void fetchNextPage()}>{labels.retry}</Button>
      </div>
    )
  }
  if (!hasNextPage) return null
  return (
    <div className="load-more" ref={end}>
      {isFetchingNextPage ? <p className="hint" role="status">{labels.loading}</p> : null}
      <Button type="button" variant="secondary" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>{labels.more}</Button>
    </div>
  )
}
