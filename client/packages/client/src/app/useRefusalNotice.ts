import { useEffect } from 'react'
import { setRefusalHandler } from '@penfii/api-client'
import { notify } from '../design/notices'
import { lifecycleMessage, wasWorded } from '../ui/errorText'

/**
 * A write that an archived or trashed Project or channel refused must say why in the person's language, whichever screen
 * sent it (PFI-156). A screen that turns the error into words (`errorText`, or a text of its own marked with `markWorded`)
 * shows its own line; for every other one the app shows this notice, after the screen has had its turn.
 */
export function useRefusalNotice(): void {
  useEffect(() => {
    setRefusalHandler((error) => {
      window.setTimeout(() => {
        if (wasWorded(error)) return
        const message = lifecycleMessage(error)
        if (message) notify({ kind: 'error', message })
      }, 0)
    })
    return () => setRefusalHandler(null)
  }, [])
}
