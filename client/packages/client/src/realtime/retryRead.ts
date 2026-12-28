import { isApiError } from '@penfii/api-client'
import { backoffMs } from './liveSocket'

/**
 * A read that follows a live notice (or first fills a screen) is not dropped when it fails: the change it would have brought
 * has no second notice. It is tried again with the socket's growing pauses, and at once when the browser is online again or a
 * socket connects (`wakeReads`). What the server refuses for good is not repeated. A read refused as too many
 * (PFI-230) waits at least as long as the server asked, and no wake cuts that short.
 */

const sleepers = new Set<() => void>()
/** Counts the wakes, so one that came while a read was on the wire is not slept through. */
let wakes = 0

export function wakeReads(): void {
  wakes += 1
  for (const wake of [...sleepers]) wake()
}

if (typeof window !== 'undefined') window.addEventListener('online', wakeReads)

const isFinal = (error: unknown) => isApiError(error) && (error.status === 401 || error.status === 403 || error.status === 404)

/** The pause the server asked for, in milliseconds; 0 when it asked for none. */
function askedPause(error: unknown): number {
  if (!isApiError(error) || error.code !== 'rate_limited') return 0
  const seconds = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds
  return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 0
}

/** Resolves with the first answer. Rejects with a refusal, or with the abort reason when nobody wants the answer any more. */
export async function readUntilAnswered<T>(read: () => Promise<T>, signal: AbortSignal, onFail?: (error: unknown) => void): Promise<T> {
  for (let failures = 1; ; failures += 1) {
    signal.throwIfAborted()
    const seen = wakes
    try {
      return await read()
    } catch (error) {
      signal.throwIfAborted()
      if (isFinal(error)) throw error
      onFail?.(error)
      const asked = askedPause(error)
      if (asked === 0 && seen !== wakes) continue
      await new Promise<void>((resolve) => {
        const wake = () => {
          window.clearTimeout(timer)
          sleepers.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        const timer = window.setTimeout(wake, Math.max(asked, backoffMs(failures, Math.random)))
        if (asked === 0) sleepers.add(wake)
        signal.addEventListener('abort', wake)
      })
    }
  }
}
