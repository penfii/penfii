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

export function errorText(error: unknown, fallback: string, unavailable = fallback): string {
  const lifecycle = lifecycleMessage(error)
  if (lifecycle) {
    markWorded(error)
    return lifecycle
  }
  if (isNotFound(error)) return fallback
  if (isDbUnavailable(error)) return unavailable
  if (isApiError(error) && error.message.trim().length > 0) return error.message
  return fallback
}
