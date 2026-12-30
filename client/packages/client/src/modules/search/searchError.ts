import { isApiError } from '@penfii/api-client'
import type { I18nValue } from './resultMeta'

const KNOWN = ['unsupported_key', 'invalid_status', 'invalid_date', 'invalid_value', 'unsupported_syntax', 'unknown_filter_value', 'query_too_long', 'invalid_cursor', 'ambiguous_filter']

/** Why a search failed, in the words the Search screen and the quick jump share (PFI-362). */
export function searchErrorMessage(t: I18nValue['t'], error: unknown): string {
  if (!isApiError(error)) return t('search2.error.generic')
  if (error.status === 503) return t('search2.unavailable')
  const details = error.details as { token?: string } | undefined
  const token = typeof details?.token === 'string' ? details.token : ''
  if (error.code === 'unsupported_syntax' && token.startsWith('"')) return t('search2.error.open_quote', { token })
  const key = `search2.error.${error.code}` as const
  return KNOWN.includes(error.code) ? t(key as 'search2.error.invalid_value', { token }) : t('search2.error.generic')
}

/** Trying again can help with the network, the server or the index, never with what was typed. */
export const searchRetryable = (error: unknown): boolean => !isApiError(error) || error.status >= 500
