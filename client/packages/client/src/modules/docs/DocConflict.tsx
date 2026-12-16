import { useEffect, useId, useMemo, useRef } from 'react'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { lineChanges } from '../markdown-editor/mergeText'

/** One side of the comparison: the whole text, lines the other side does not have marked by a sign and by words. */
function Side({ title, text, other }: { title: string; text: string; other: string }) {
  const { t } = useI18n()
  const changed = useMemo(() => lineChanges(text, other), [text, other])
  return (
    <div className="doc-conflict-side">
      <h4>{title}</h4>
      <pre className="doc-conflict-text" tabIndex={0}>
        {text.split('\n').map((line, index) => (
          // Lines are positions in a text that does not change while the view is open.
          <span key={index} className={changed[index] ? 'doc-conflict-line is-changed' : 'doc-conflict-line'}>
            <span className="doc-conflict-mark" aria-hidden="true">{changed[index] ? '▌' : ' '}</span>
            {changed[index] ? <span className="visually-hidden">{t('docs.conflict.changedLine')} </span> : null}
            <span>{line}</span>
            {'\n'}
          </span>
        ))}
      </pre>
    </div>
  )
}

/**
 * Shown when someone else saved the page first (M51). My text is kept; it is shown next to the latest saved text, and
 * the person chooses: my changes on top of the latest, drop mine, overwrite (asked again, their text kept as a Version
 * first), or go on writing on the old base (the next save asks again). Nothing is overwritten without being asked.
 */
export function DocConflict({
  mine, latest, savedBy, savedAt, again, tooDifferent = false, busy, onApply, onDiscard, onOverwrite, onKeep,
}: {
  mine: string
  latest: string
  savedBy: string
  savedAt: string
  again: boolean
  /** The texts cannot be matched line by line: re-apply is not offered, the choice is by side. */
  tooDifferent?: boolean
  busy: boolean
  onApply: () => void
  onDiscard: () => void
  onOverwrite: () => void
  onKeep: () => void
}) {
  const { t } = useI18n()
  const titleId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  // The person pressed Save somewhere in a long text: the panel comes to them, its heading read first (X2-13).
  useEffect(() => {
    heading.current?.scrollIntoView?.({ block: 'start' })
    heading.current?.focus({ preventScroll: true })
  }, [])
  return (
    <section className="doc-conflict" aria-labelledby={titleId}>
      <h3 id={titleId} ref={heading} tabIndex={-1}>{t('docs.conflict.title')}</h3>
      <p>{t('docs.conflict.body')}</p>
      <p className="doc-conflict-who">{t('docs.conflict.savedBy', { name: savedBy, time: savedAt })}</p>
      {again ? <p className="doc-conflict-again" role="alert">{t('docs.conflict.again')}</p> : null}
      {tooDifferent ? <p className="doc-conflict-again" role="alert">{t('docs.conflict.tooDifferent')}</p> : null}
      <p className="hint">{t('docs.conflict.legend')}</p>
      <div className="doc-conflict-sides">
        <Side title={t('docs.conflict.mine')} text={mine} other={latest} />
        <Side title={t('docs.conflict.latest')} text={latest} other={mine} />
      </div>
      <div className="doc-banner-actions">
        {tooDifferent ? null : <Button disabled={busy} onClick={onApply}>{t('docs.conflict.apply')}</Button>}
        <Button variant="secondary" disabled={busy} onClick={onDiscard}>{t('docs.conflict.discard')}</Button>
        <Button variant="secondary" disabled={busy} onClick={onOverwrite}>{t('docs.conflict.overwrite')}</Button>
        <Button variant="ghost" disabled={busy} onClick={onKeep}>{t('docs.save.keepDraft')}</Button>
      </div>
    </section>
  )
}
