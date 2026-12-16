import { useCallback, useRef, useState } from 'react'

export type SubmitResult<T> = { status: 'done'; value: T } | { status: 'failed'; error: unknown } | { status: 'skipped' }

/**
 * One request at a time for a form (PFI-089): a second click or Enter while the first request is on its way is skipped,
 * not sent again. `busy` is for the submit button and for keeping the dialog open. A failure is returned, never thrown,
 * and nothing here touches the form's state, so what the person typed stays for another try.
 */
export function useSubmitOnce() {
  const working = useRef(false)
  const [busy, setBusy] = useState(false)
  const run = useCallback(async <T,>(action: () => Promise<T>): Promise<SubmitResult<T>> => {
    if (working.current) return { status: 'skipped' }
    working.current = true
    setBusy(true)
    try {
      return { status: 'done', value: await action() }
    } catch (error) {
      return { status: 'failed', error }
    } finally {
      working.current = false
      setBusy(false)
    }
  }, [])
  /** True from the moment a request starts, before React shows `busy`: for a close guard that runs in the same event. */
  const isWorking = useCallback(() => working.current, [])
  return { busy, run, isWorking }
}
