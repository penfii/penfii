import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import type { KeptDraft } from './useKeptDraft'

/** Says which draft the form holds or could take. */
export function CreateDraftNotices({ kept, changed, busy, onTake, onDiscardOffered, onDiscard }: { kept: KeptDraft; changed: boolean; busy: boolean; onTake: () => void; onDiscardOffered: () => void; onDiscard: () => void }) {
  const { t, locale } = useI18n()
  const { offered, restored, legacy } = kept
  return (
    <>
      {offered && !restored && !changed ? (
        <div className="draft-restored" role="status">
          <span>{t('work.draft.otherTab', { time: formatStamp(new Date(offered.draft.updatedAt).toISOString(), locale), title: offered.draft.title.trim() || '—' })}</span>
          <button type="button" className="link-button" disabled={busy} onClick={onTake}>{t('work.draft.useOther')}</button>
          <button type="button" className="link-button" disabled={busy} onClick={onDiscardOffered}>{t('work.draft.discardOther')}</button>
        </div>
      ) : null}
      {restored ? (
        <div className="draft-restored" role="status">
          <span>
            {t('work.draft.restored', { time: formatStamp(new Date(restored.draft.updatedAt).toISOString(), locale) })}
            {restored.draft.hadAttachments ? ` ${t('work.draft.attachmentsLost')}` : ''}
            {restored.dropped ? ` ${t('work.draft.partial')}` : ''}
          </span>
          <button type="button" className="link-button" disabled={busy} onClick={onDiscard}>{t('work.draft.discard')}</button>
        </div>
      ) : null}
      {legacy ? <div role="status" className="draft-restored">
        {kept.conversionFailed ? <>
          <span>{t('work.draft.conversionFailed')}</span>
          <button type="button" className="link-button" onClick={kept.retryConversion}>{t('work.panel.retry')}</button>
        </> : t('loading')}
      </div> : null}
    </>
  )
}
