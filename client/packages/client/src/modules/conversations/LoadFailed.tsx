import { useI18n } from '../../i18n/I18nProvider'

/** The first read of a conversation or thread failed. It is being tried again behind this; the button does it now. */
export function LoadFailed({ refocus, onRetry }: { /** The person already pressed it: the keyboard comes back to it. */ refocus: boolean; onRetry: () => void }) {
  const { t } = useI18n()
  return (
    <div className="load-failed">
      <p className="form-error" role="alert">{t('conversation.loadFailed')}</p>
      <button type="button" className="btn btn-secondary" autoFocus={refocus} onClick={onRetry}>{t('query.retry')}</button>
    </div>
  )
}
