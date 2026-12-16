import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { newIdempotencyKey } from '@penfii/api-client'
import { isOfflineRefusal } from '../../app/offlineWrites'
import { runTrackedSend } from './sendState'

export type OutboundAttempt = {
  phase: 'sending' | 'failed'
  /** The Markdown being sent, kept for a retry. */
  text: string
  idempotencyKey: string
  /** The send was refused because the app is offline: nothing reached the server (C-5b). */
  offline?: boolean
}

export function useOutboundMessage() {
  const [attempt, setAttempt] = useState<OutboundAttempt | null>(null)
  // The in-flight send key stays in memory until the post succeeds.
  const keyRef = useRef<string | null>(null)
  const sendingRef = useRef(false)

  async function submit(text: string, execute: (idempotencyKey: string) => Promise<void>): Promise<boolean> {
    if (sendingRef.current) return false
    const idempotencyKey = keyRef.current ?? newIdempotencyKey()
    keyRef.current = idempotencyKey
    sendingRef.current = true
    flushSync(() => {
      setAttempt({ phase: 'sending', text, idempotencyKey })
    })
    const result = await runTrackedSend({
      idempotencyKey,
      execute,
      onPhase: (phase, _key, cause) => {
        if (phase === 'failed') setAttempt({ phase: 'failed', text, idempotencyKey, offline: isOfflineRefusal(cause) })
      },
    })
    sendingRef.current = false
    if (result.phase === 'sent') {
      keyRef.current = null
      setAttempt(null)
      return true
    }
    keyRef.current = result.idempotencyKey
    setAttempt({ phase: 'failed', text, idempotencyKey: result.idempotencyKey, offline: isOfflineRefusal(result.cause) })
    return false
  }

  return { attempt, submit }
}
