import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import type { ShortState } from './shortCount'
import './ShortCountLine.css'

/** How long a pause in typing is before a change of state is said. */
export const SHORT_COUNT_SAY_MS = 700

/**
 * The count under a short field. The visible line describes the text (`aria-describedby`) and is not live; one polite
 * status says a change of state once typing pauses: near the limit, over it, back within it. A state the text leaves again
 * before the pause is never said, and the state the field opened in is not said at all. `onDemand`: the status is not in the
 * page until the state first changes, so a form of many counted inputs does not carry one empty status for each.
 */
export function ShortCount({ id, length, max, state, shown, quiet, onDemand = false }: { id: string; length: number; max: number; state: ShortState; shown: boolean; quiet: ShortState | null; onDemand?: boolean }) {
  const { t } = useI18n()
  const left = Math.max(0, max - length)
  const over = Math.max(0, length - max)
  const vars = { count: String(length), max: String(max), left: String(left), over: String(over) }
  const [news, setNews] = useState('')
  const said = useRef(state)
  const [moved, setMoved] = useState(false)
  if (state !== said.current && !moved) setMoved(true)
  useEffect(() => {
    if (state === said.current) return
    const timer = window.setTimeout(() => {
      const from = said.current
      said.current = state
      const next = state === 'over'
        ? t('mdEditor.shortSayOver', vars)
        : from === 'over'
          ? t('mdEditor.shortSayBack')
          : state === 'near' && quiet !== 'near'
            ? t('mdEditor.shortSayNear', vars)
            : ''
      if (!next) return
      // Emptied first, so the same sentence said again later is still a change for the screen reader.
      setNews('')
      window.setTimeout(() => setNews(next), 30)
    }, SHORT_COUNT_SAY_MS)
    return () => window.clearTimeout(timer)
    // The numbers in the sentence are the ones when typing pauses.
  }, [state, length]) // eslint-disable-line react-hooks/exhaustive-deps
  const text = state === 'over' ? t('mdEditor.shortOver', vars) : state === 'near' ? t('mdEditor.shortNear', vars) : t('mdEditor.shortCount', vars)
  return (
    <>
      {shown ? <p id={id} className="short-count" data-state={state}>{text}</p> : null}
      {onDemand && !moved ? null : <span className="visually-hidden" role="status" data-short-count-news="">{news}</span>}
    </>
  )
}
