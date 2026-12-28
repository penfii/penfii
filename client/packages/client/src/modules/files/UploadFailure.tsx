import { Button, IconButton } from '../../design/ui'
import { CloseIcon } from '../../design/icons'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import type { UploadFailure as Failure } from './useFileUploads'
import { formatSize } from './formatSize'

/** What a failed upload says (C-2b): the same words in the tray of a message or comment and in the text of a Doc or description. */
export function failureText(failure: Failure | null, limit: number | null, t: (key: MessageKey, values?: Record<string, string>) => string): string {
  if (failure === 'tooLarge') return limit !== null ? t('composer.uploadTooLarge', { limit: formatSize(limit) }) : t('composer.uploadRejected')
  if (failure === 'rejected') return t('composer.uploadRejected')
  if (failure === 'empty') return t('composer.uploadEmpty')
  if (failure === 'left') return t('composer.uploadLeft')
  if (failure === 'lost') return t('composer.uploadLost')
  if (failure === 'swept') return t('composer.uploadSwept')
  if (failure === 'full') return t('error.storageFull')
  if (failure === 'unavailable') return t('error.storageUnavailable')
  if (failure === 'server') return t('composer.uploadNotDone')
  return t('composer.uploadFailed')
}

/** The failed upload's alert, its retry (only a transfer that did not finish can be tried again) and its remove, one component for every place. */
export function UploadFailure({ text, filename, canRetry, busy = false, onRetry, onRemove }: {
  text: string
  filename: string
  canRetry: boolean
  busy?: boolean
  onRetry: () => void
  onRemove: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="upload-failure">
      <span className="attachment-fallback" role="alert">{text}</span>
      {canRetry ? <Button type="button" variant="secondary" disabled={busy} onClick={onRetry}>{t('composer.retry')}</Button> : null}
      <IconButton label={`${t('composer.removeFile')}: ${filename}`} className="attachment-action" disabled={busy} onClick={onRemove}><CloseIcon /></IconButton>
    </div>
  )
}
