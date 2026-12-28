import { useRef } from 'react'
import type { Versioned, VersionedDraft } from '../app/useVersionedDraft'
import { Button } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'
import { useShowRefusal } from './useShowRefusal'

/**
 * What a settings form says about its draft, in one place above its save button: a save refused because someone saved first, what "apply my
 * changes" did, a change made elsewhere, and a failed read. Focus moves here when the button that was pressed goes away.
 */
export function DraftNotice<V>({ draft, reread, readFailed, describe, onDiscarded }: {
  draft: VersionedDraft<V>
  reread: () => Promise<Versioned<V>>
  /** The query's last read failed and what it read before is still on screen. */
  readFailed?: boolean
  /** The person chose the latest over what they wrote, and it was read. */
  onDiscarded?: () => void
  /** The name of an item both sides changed, and its latest value in words. */
  describe: (key: string, latest: V) => { name: string; latest: string }
}) {
  const { t } = useI18n()
  const box = useRef<HTMLDivElement>(null)
  const focusHere = () => box.current?.focus()
  const choosing = draft.phase === 'conflict' || draft.phase === 'applyFailed'
  const latest = draft.latestValue
  useShowRefusal(choosing, box)
  const both = latest === undefined ? [] : draft.both.map((key) => ({ key, ...describe(key, latest) }))
  return (
    <div className="draft-notice" ref={box} tabIndex={-1}>
      {choosing ? (
        <>
          <p className="board-error" role="alert">{t('draft.conflict')}</p>
          <div className="draft-notice-actions">
            <Button type="button" variant="secondary" disabled={draft.applying} onClick={() => void draft.applyMine(reread).then(focusHere)}>{t('draft.applyMine')}</Button>
            <Button type="button" variant="ghost" disabled={draft.applying} onClick={() => void draft.takeLatest(async () => { const latest = await reread(); onDiscarded?.(); return latest }).then(focusHere)}>{t('draft.takeLatest')}</Button>
          </div>
        </>
      ) : null}
      {draft.phase === 'applied' ? <p className="hint" role="status">{t('draft.applied')}</p> : null}
      {both.length > 0 ? (
        <>
          <p className="hint" role="status">{t('draft.both', { items: both.map((item) => item.name).join(', ') })}</p>
          <ul>
            {both.map((item) => (
              <li key={item.key}>
                <span>{item.name} · {t('profile.conflict.latest')}: {item.latest}</span>{' '}
                <Button type="button" variant="ghost" aria-label={`${item.name} ${t('profile.conflict.useLatest')}`} onClick={() => { draft.takeItem(item.key); focusHere() }}>{t('profile.conflict.useLatest')}</Button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {draft.phase === 'idle' && draft.changedElsewhere ? <p className="hint" role="status">{t('draft.changedElsewhere')}</p> : null}
      {draft.phase === 'applyFailed' || readFailed ? <p className="board-error" role="alert">{t('draft.readFailed')}</p> : null}
    </div>
  )
}
