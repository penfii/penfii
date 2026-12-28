import { useEffect, useRef, useState } from 'react'
import { isApiError } from '@penfii/api-client'

const FIRST_WAIT_MS = 2_000
const LONGEST_WAIT_MS = 30_000

/** No answer at all (the network), or the server or what stands before it failed: a restart looks like this. A 4xx is an answer. */
const isNoAnswer = (error: unknown): boolean => !isApiError(error) || error.status >= 500

type Read = { isError: boolean; isPending: boolean; data: unknown; error: unknown; errorUpdatedAt: number; refetch: () => unknown }

/**
 * A read that the server does not answer (everybody meets this at an upgrade): it is asked again by itself, with a
 * pause that grows to half a minute, only while the page is visible, until there is a real answer. Returns the failure
 * to say in place of what was never read, also while the next ask is under way (the query is "pending" again then), or
 * null. A later failure of a read that has data is asked again too, and says nothing.
 */
export function useServerWait(read: Read): unknown {
  const failure = read.isError && isNoAnswer(read.error) ? read.error : null
  const [kept, setKept] = useState<unknown>(null)
  if (failure !== null && kept !== failure) setKept(failure)
  if (kept !== null && failure === null && !read.isPending) setKept(null)

  const waits = useRef(0)
  const asked = useRef(0)
  const { errorUpdatedAt, refetch } = read
  const failedAt = failure === null ? 0 : errorUpdatedAt
  const waiting = failure !== null || (kept !== null && read.isPending)
  useEffect(() => {
    if (!waiting) waits.current = 0
  }, [waiting])
  useEffect(() => {
    if (failedAt === 0) return
    const wait = Math.min(FIRST_WAIT_MS * 2 ** waits.current, LONGEST_WAIT_MS)
    let timer: number | undefined
    const plan = () => {
      window.clearTimeout(timer)
      if (document.visibilityState !== 'visible' || asked.current === failedAt) return
      timer = window.setTimeout(() => {
        asked.current = failedAt
        waits.current += 1
        void refetch()
      }, wait)
    }
    plan()
    document.addEventListener('visibilitychange', plan)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', plan)
    }
  }, [failedAt, refetch])

  if (read.data !== undefined) return null
  return failure ?? (read.isPending ? kept : null)
}
