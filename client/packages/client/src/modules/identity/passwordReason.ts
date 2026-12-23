import { isApiError } from '@penfii/api-client'
import type { MessageKey } from '../../i18n/messages'

/** Why a new password was refused: the server sends one of these fixed English sentences, with no code of its own. */
const REASONS: Record<string, MessageKey> = {
  'password must be at least 15 characters': 'password.tooShort',
  'password must be at most 128 characters': 'password.tooLong',
  'password is too easy to guess; use a longer phrase that is not a common word or pattern': 'password.tooCommon',
}

/** The message key for a refused new password, or null for any other error. */
export function passwordReasonKey(error: unknown): MessageKey | null {
  return isApiError(error) && error.code === 'validation' ? (REASONS[error.message] ?? null) : null
}
