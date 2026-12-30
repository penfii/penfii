import { isApiError, isDbUnavailable, isNotFound, type ApiError } from '@penfii/api-client'
import { loadedCatalog } from '../i18n/catalog'
import { initialLocale } from '../i18n/locale'
import type { MessageKey } from '../i18n/messages'

/**
 * The sentence for a write that an archived or trashed Project or channel refused (PFI-156), in the person's language, or
 * null for any other error. This is the one place the lifecycle codes are turned into words: `errorText` uses it, so every
 * screen that shows an API error shows the same sentence, and the app-wide notice for a refusal that nobody worded (see
 * `app/useRefusalNotice`) uses it too.
 */
export function lifecycleMessageKey(error: unknown): MessageKey | null {
  if (!isApiError(error)) return null
  switch (error.code) {
    case 'project_archived':
      return 'life.refused.project'
    case 'project_trashed':
      return 'life.refused.projectTrashed'
    case 'channel_trashed':
      return 'life.refused.channelTrashed'
    case 'channel_read_only': {
      const reason = (error.details as { reason?: unknown } | undefined)?.reason
      const word = typeof reason === 'string' ? reason.toLowerCase() : ''
      if (word === 'project') return 'life.refused.project'
      if (word === 'channel') return 'life.refused.channel'
      if (word === 'team') return 'message.readOnlyRefused'
      return 'life.refused.readOnly'
    }
    case 'state_changed':
      return 'life.changed.state'
    default:
      return /^(project|channel)_(already_archived|not_archived|already_trashed|not_trashed)$/.test(error.code) ? 'life.same.archived' : null
  }
}

/** Texts outside a component: the language is the one the person chose or the browser asks for, and its catalog is loaded by the time any screen shows an error. */
function textNow(key: MessageKey): string | null {
  return loadedCatalog(initialLocale())?.[key] ?? null
}

/** Errors a screen has already put into words: the app-wide notice leaves them alone. */
const worded = new WeakSet<object>()

export function wasWorded(error: ApiError): boolean {
  return worded.has(error)
}

export function markWorded(error: unknown): void {
  if (typeof error === 'object' && error !== null) worded.add(error)
}

export function lifecycleMessage(error: unknown): string | null {
  const key = lifecycleMessageKey(error)
  return key ? textNow(key) : null
}

/** A sign-in lock lasts minutes: then the person is told how many, not "a moment". */
function rateLimitedText(error: ApiError): string | null {
  const seconds = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds
  if (typeof seconds !== 'number' || seconds <= 60) return textNow('common.error.rateLimited')
  return textNow('common.error.rateLimitedMinutes')?.replace('{minutes}', String(Math.ceil(seconds / 60))) ?? null
}

/**
 * No answer from Penfii itself: the request got none (fetch fails with a TypeError), or what stands before the server
 * failed for it (a 5xx with no code, or a 502/503/504 with no sentence). An upgrade looks like this.
 */
function isNoAnswer(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (!isApiError(error) || error.status < 500) return false
  return error.code === 'error' || ([502, 503, 504].includes(error.status) && isStatusOnly(error))
}

/** The api client's stand-in for an answer that brought no sentence ("HTTP 502"): never shown to a person. */
function isStatusOnly(error: ApiError): boolean {
  return error.message === `HTTP ${String(error.status)}`
}

/**
 * The catalog key for a refused command of a dialog whose texts are `<prefix>.<code>`, `<prefix>.notAllowed` and
 * `<prefix>.generic`: a code the dialog words, else "not allowed" for 403 and 404 (what the person may not see looks
 * like what is not there), else the general sentence. A key that no catalog has does not type-check where it is used.
 */
export function refusalKey<Prefix extends string, Code extends string>(error: unknown, prefix: Prefix, codes: readonly Code[]): `${Prefix}.${Code | 'notAllowed' | 'generic'}` {
  if (isApiError(error)) {
    const known = codes.find((code) => code === error.code)
    if (known !== undefined) return `${prefix}.${known}`
    if (error.status === 403 || error.status === 404) return `${prefix}.notAllowed`
  }
  return `${prefix}.generic`
}

export function errorText(error: unknown, fallback: string, unavailable = fallback): string {
  const lifecycle = lifecycleMessage(error)
  if (lifecycle) {
    markWorded(error)
    return lifecycle
  }
  if (isNotFound(error)) return fallback
  if (isDbUnavailable(error)) return unavailable
  if (isApiError(error) && error.status === 507) return textNow('error.storageFull') ?? error.message
  if (isApiError(error) && error.code === 'storage_unavailable') return textNow('error.storageNotAnswering') ?? error.message
  // The server's own sentence is English and about sign-in attempts.
  if (isApiError(error) && error.code === 'rate_limited') return rateLimitedText(error) ?? error.message
  if (isNoAnswer(error)) return textNow('error.serverNotAnswering') ?? fallback
  // The server's sentence for its own failure ("internal error") says nothing to a person, and is English only.
  if (isApiError(error) && error.status >= 500) return fallback
  // The server's reason for a refusal exists in English only: another language says what failed first and quotes it.
  if (isApiError(error) && !isStatusOnly(error) && error.message.trim().length > 0) {
    return textNow('error.serverReason')?.replace('{what}', () => fallback).replace('{reason}', () => error.message) ?? error.message
  }
  return fallback
}
