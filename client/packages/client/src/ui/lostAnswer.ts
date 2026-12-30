import { useState } from 'react'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import { isOfflineRefusal } from '../app/offlineWrites'

/**
 * Nobody knows whether the server did it: no answer came, or one that does not say (as the API client counts them). Only a
 * refusal says that nothing was made or saved. A write stopped because the browser is offline was never sent.
 *
 * What a screen says then: lost.again where a repeat has the same Idempotency-Key, lost.check where a repeat may make a second
 * one, lost.save for a change of what exists, lost.done for a command whose result can be seen on the screen.
 */
export function noAnswer(cause: unknown): boolean {
  if (isOfflineRefusal(cause)) return false
  return !isApiError(cause) || cause.status === 0 || cause.status === 408 || cause.status >= 500
}

/**
 * The Idempotency-Keys of a form: a retry of the same content reuses its key, so a request whose answer was lost is not done
 * twice (PFI-215), also when something else was sent in between. A form that stays on screen after a success forgets them
 * then: the same content is a new wish.
 */
export function useRetryKey(): { keyFor: (body: object) => string; forget: () => void } {
  const [keys] = useState(() => {
    const sent = new Map<string, string>()
    return {
      keyFor: (body: object) => {
        const signature = JSON.stringify(body)
        const key = sent.get(signature) ?? newIdempotencyKey()
        sent.set(signature, key)
        return key
      },
      forget: () => sent.clear(),
    }
  })
  return keys
}
