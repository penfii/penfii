import type { QueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'

/** The server or its database could not answer: nothing is wrong with the question, so it is worth asking again. */
export function isServerUnavailable(error: unknown): boolean {
  // `fetch` rejects with a TypeError when no answer came at all.
  if (error instanceof TypeError) return true
  return isApiError(error) && (error.status === 502 || error.status === 503 || error.status === 504)
}

/**
 * Reads again what is on screen and failed because the server was unavailable (UI-1 O-9), with or without an earlier
 * answer: a screen says the failure over old rows too, and nothing else would ask for them again (UI-2 O-14). The callers
 * are signs that it may
 * be back: the notice socket's `ready` and its heartbeat (the socket stays up while only the database is down,
 * and only a beat that carries the access version shows the database answering) and the
 * browser coming online. No timer of its own, so at most one try per failed read for each sign.
 */
export function retryFailedReads(client: QueryClient): void {
  void client.refetchQueries(
    { type: 'active', predicate: (query) => query.state.status === 'error' && query.state.fetchStatus === 'idle' && isServerUnavailable(query.state.error) },
    { cancelRefetch: false },
  )
}
