import { isApiError } from '@penfii/api-client'

/**
 * Whether the server refused a read because the person may not see it (any more): the one place that decides it. A refusal means that what was
 * read before must go from the screen; every other failure (network, 5xx, 409, 429) keeps it.
 *
 * Not a refusal: 403 `reauth_required` asks for a fresh sign-in, and the code `error` is what the API client gives an answer that is not JSON
 * (a proxy, a deployment in progress), which says nothing about access. A 404 counts only as `not_found`, how the server names what a person
 * may not know of.
 */
export function isAccessRefusal(error: unknown): boolean {
  if (!isApiError(error)) return false
  if (error.status === 404) return error.code === 'not_found'
  return error.status === 403 && error.code !== 'reauth_required' && error.code !== 'error'
}
