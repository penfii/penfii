import { useEffect, useRef } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { PinIcon } from '../../design/icons'
import { Button } from '../../design/ui'

/** "Show more (50/1,240)", which also shows more on its own once it scrolls into view. */
export function ShowMore({ shown, total, onMore, onSeen }: { shown: number; total: number; onMore: () => void; onSeen: () => void }) {
  const { t, locale } = useI18n()
  const end = useRef<HTMLDivElement>(null)
  const seen = useRef(onSeen)
  useEffect(() => {
    seen.current = onSeen
  })
  // Watched anew after each step: an end that is still in view asks again.
  useEffect(() => {
    const element = end.current
    if (!element || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      seen.current()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [shown])
  return (
    <div className="load-more cap-more" ref={end}>
      <Button type="button" variant="secondary" onClick={onMore}>{t('work.cap.more', { shown: shown.toLocaleString(locale), total: total.toLocaleString(locale) })}</Button>
    </div>
  )
}

/** The head of a Ticket drawn apart, below the button: its place in the list, and drawing everything up to it. */
export function PinnedHead({ at, total, onUpTo }: { at: number; total: number; onUpTo: () => void }) {
  const { t, locale } = useI18n()
  return (
    <div className="cap-pinned-head">
      <span className="hint cap-pinned-place"><PinIcon />{t('work.cap.place', { n: (at + 1).toLocaleString(locale), total: total.toLocaleString(locale) })}</span>
      <button type="button" className="link-button" onClick={onUpTo}>{t('work.cap.upTo')}</button>
    </div>
  )
}
