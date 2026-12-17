import { isApiError } from '@penfii/api-client'

/**
 * A 400 that names the rule's name or description ("description must be at most 2000 characters"): the server's own sentence goes
 * under that field (PFI-140). The client counts the same way and refuses first, so this is the answer when the two disagree
 * (an older client, or a limit that changed). Anything else is not a field's.
 */
export function serverFieldError(caught: unknown): { field: 'name' | 'description'; message: string } | null {
  if (!isApiError(caught) || caught.status !== 400) return null
  const field = /^(name|description)\b/.exec(caught.message)?.[1]
  return field === 'name' || field === 'description' ? { field, message: caught.message } : null
}
