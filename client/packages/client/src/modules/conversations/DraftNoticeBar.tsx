import { useI18n } from '../../i18n/I18nProvider'
import type { DraftNotice } from './draftController'

/** Says, above a compose box, that another tab changed its Draft, and offers the text that was not taken (QA1-E2E-004). */
export function DraftNoticeBar({ notice, onDismiss }: { notice: DraftNotice | null; onDismiss: () => void }) {
  const { t } = useI18n()
  if (!notice) return null
  return (
    <div className="draft-notice" role="status">
      {notice.kind === 'sent' ? (
        <span>{t('draft.sentPart', { text: notice.sent.length > 40 ? `${notice.sent.slice(0, 40)}…` : notice.sent })}</span>
      ) : (
        <span>{t(notice.kind === 'replaced' ? 'draft.replaced' : 'draft.kept')}</span>
      )}
      {notice.kind === 'replaced' ? (
        <button type="button" onClick={notice.undo}>{t('draft.restoreMine')}</button>
      ) : notice.kind === 'sent' ? (
        <button type="button" onClick={notice.remove}>{t('draft.removeSent')}</button>
      ) : (
        <button type="button" onClick={notice.use}>{t('draft.useOther')}</button>
      )}
      <button type="button" onClick={onDismiss}>{t('draft.dismiss')}</button>
    </div>
  )
}
