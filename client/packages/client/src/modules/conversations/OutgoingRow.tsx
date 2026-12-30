import type { DisplayNames } from '../../markdown/env'
import { ChatBody } from './chatMarkdown'
import { useI18n } from '../../i18n/I18nProvider'
import { noAnswer } from '../../ui/lostAnswer'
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
  // "Not sent" is said only of what the server refused or what never left (offline, which the app says as a whole).
  const lost = attempt.phase === 'failed' && !attempt.offline && noAnswer(attempt.cause)
  const old = attempt.since !== undefined && Date.now() - attempt.since > KEYS_KEPT_MS
  return (
    <article
      className={attempt.phase === 'sending' ? 'message outgoing-sending' : 'message outgoing-failed'}
      data-send-phase={attempt.phase}
    >
      <header className="message-meta">
        <strong>{names[userId] ?? userId}</strong>
        <span>{attempt.phase === 'sending' ? t('message.sending') : t(lost ? 'message.unconfirmed' : 'message.failed')}</span>
      </header>
      <ChatBody source={attempt.text} names={names} />
      {lost && !old ? <p className="form-error" role="alert">{t('message.lost')}</p> : null}
      {attempt.phase === 'failed' && old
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
