import { useCallback, useEffect, useRef, useState } from 'react'
import { isApiError } from '@penfii/api-client'
import { isOfflineRefusal, useClearWhenOnline } from '../../app/offlineWrites'
import { useI18n } from '../../i18n/I18nProvider'
import { errorText, markWorded } from '../../ui/errorText'
import { readOnlyReason } from '../spaces/lifecycle'

/** The line under a message row that says why something done to the message did not happen. */
export function useRowError(readOnly: boolean) {
  const { t } = useI18n()
  const [error, setError] = useState<string | null>(null)
  const clearOffline = useCallback(() => setError((now) => (now === t('offline.write') ? null : now)), [t])
  useClearWhenOnline(error === t('offline.write'), clearOffline)
  // The refusal "the channel became read-only" is true only while it is: when the Team is restored the line goes, the typed text stays, and any other error is left as it is.
  const wasReadOnly = useRef(readOnly)
  useEffect(() => {
    if (wasReadOnly.current && !readOnly) setError((now) => (now === t('message.readOnlyRefused') || now === t('life.refused.project') || now === t('life.refused.channel') ? null : now))
    wasReadOnly.current = readOnly
  }, [readOnly, t])
  /** The text of a refused write: a channel that turned read-only says why in the person's language (the edit box keeps the text). */
  function writeError(caught: unknown): string {
    if (isApiError(caught) && caught.status === 409 && caught.code === 'channel_read_only') {
      markWorded(caught)
      // The Project or the channel itself is archived (PFI-156); anything else keeps the Team wording.
      const reason = readOnlyReason(caught)
      return reason === 'PROJECT' ? t('life.refused.project') : reason === 'CHANNEL' ? t('life.refused.channel') : t('message.readOnlyRefused')
    }
    if (isOfflineRefusal(caught)) return t('offline.write')
    return errorText(caught, t('error.generic'), t('error.dbUnavailable'))
  }

  return { error, setError, writeError }
}
