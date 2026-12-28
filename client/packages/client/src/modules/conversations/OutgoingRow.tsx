import type { DisplayNames } from '../../markdown/env'
import { ChatBody } from './chatMarkdown'
import { isDbUnavailable } from '@penfii/api-client'
import { useI18n } from '../../i18n/I18nProvider'
import { isServerUnavailable } from '../../realtime/retryFailed'
import type { OutboundAttempt } from './useOutboundMessage'
import { Button } from '../../design/ui'

/** How long the server keeps the keys of sends (its retention's default and minimum): later, "again" can post twice. */
const KEYS_KEPT_MS = 7 * 24 * 60 * 60 * 1000

export function OutgoingRow({
  attempt,
  userId,
  names,
  onRetry,
}: {
  attempt: OutboundAttempt
  userId: string
  names: DisplayNames
  onRetry: () => void
}) {
  const { t } = useI18n()
  // Offline is said by the app as a whole; a refusal of the message itself keeps its own notice.
  const why = attempt.phase !== 'failed' || attempt.offline ? null
    : isDbUnavailable(attempt.cause) ? t('error.dbUnavailable')
      : isServerUnavailable(attempt.cause) ? t('error.serverNotAnswering') : null
  return (
    <article
      className={attempt.phase === 'sending' ? 'message outgoing-sending' : 'message outgoing-failed'}
      data-send-phase={attempt.phase}
    >
      <header className="message-meta">
        <strong>{names[userId] ?? userId}</strong>
        <span>{attempt.phase === 'sending' ? t('message.sending') : t('message.failed')}</span>
      </header>
      <ChatBody source={attempt.text} names={names} />
      {why ? <p className="form-error" role="alert">{why}</p> : null}
      {attempt.phase === 'failed' && attempt.since !== undefined && Date.now() - attempt.since > KEYS_KEPT_MS
        ? <p className="form-error" role="alert">{t('message.maybeArrived')}</p> : null}
      {attempt.swept ? <p className="form-error" role="alert">{t('message.filesSwept', { count: attempt.swept })}</p> : null}
      {attempt.phase === 'failed' ? (
        <Button type="button" variant="secondary" onClick={onRetry}>
          {t('message.retry')}
        </Button>
      ) : null}
    </article>
  )
}
