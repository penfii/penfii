import { isDbUnavailable } from '@penfii/api-client'
import { isAccessRefusal } from './accessRefusal'
import { useI18n } from '../i18n/I18nProvider'
import { errorText } from './errorText'

type Read = { isError: boolean; error: unknown; refetch: () => unknown }

/** One Retry for several reads a part of a screen is made of: it asks again for those that failed. Null when none did. */
export function failedOf(...reads: Read[]): { error: unknown; refetch: () => void } | null {
  const failed = reads.filter((read) => read.isError)
  return failed.length === 0 ? null : { error: failed[0]!.error, refetch: () => { for (const read of failed) void read.refetch() } }
}

/**
 * Whether a failed read leaves nothing to show: nothing was ever read, or the server refused it (what was read before
 * must go then). Any other later failure keeps what is on the screen, with whatever is being typed there; the read is
 * made again by the next focus, reconnect or change.
 */
export function lostRead(read: { isError: boolean; error: unknown; data: unknown }): boolean {
  return read.isError && (read.data === undefined || isAccessRefusal(read.error))
}

/**
 * The failed state of a query: what went wrong (the database being unavailable is said as such) and a way to try again.
 * Used where a failed read would otherwise look like "loading" for ever or like an empty list.
 */
export function QueryError({ query, compact = false, message }: {
  query: { error: unknown; refetch: () => unknown }
  compact?: boolean
  /** The screen's own sentence for the failure; the database being unavailable is said as such instead. */
  message?: string
}) {
  const { t } = useI18n()
  return (
    <p className={compact ? 'query-error compact' : 'query-error'} role="alert">
      <span>{message === undefined || isDbUnavailable(query.error) ? errorText(query.error, t('error.generic'), t('error.dbUnavailable')) : message}</span>{' '}
      <button type="button" className="btn btn-ghost" onClick={() => void query.refetch()}>{t('query.retry')}</button>
    </p>
  )
}
