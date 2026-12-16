import { useEffect, useSyncExternalStore } from 'react'
import { isApiError, setWriteBlocker } from '@penfii/api-client'
import { useI18n } from '../i18n/I18nProvider'
import './offlineWrites.css'

/**
 * One policy for every screen: offline the app only reads. A write is refused in the API client at once
 * (and mutations are never queued, see queryClient), and this notice says why. Nothing is kept to be
 * sent later; after reconnecting the person does it again.
 */
const NOTICE_MS = 4000
let visible: false | 'offline.write' | 'offline.back' = false
/** A write was refused since the connection went: on reconnecting the notice says so once (SI-11). */
let refused = false
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function show(key: 'offline.write' | 'offline.back' = 'offline.write') {
  if (key === 'offline.write') refused = true
  visible = key
  clearTimeout(timer)
  timer = setTimeout(() => { visible = false; listeners.forEach((fn) => fn()) }, NOTICE_MS)
  listeners.forEach((fn) => fn())
}

function hide() {
  clearTimeout(timer)
  if (!visible) return
  visible = false
  listeners.forEach((fn) => fn())
}

/** Back online: if something was refused meanwhile, say the connection is back and that it is to be done again. */
function online() {
  if (refused) {
    refused = false
    show('offline.back')
  } else {
    hide()
  }
}

/** A write the API client refused because the app was offline: nothing reached the server. */
export function isOfflineRefusal(cause: unknown): boolean {
  return isApiError(cause) && cause.status === 0 && cause.code === 'offline'
}

/**
 * Ends a screen's own failure note once the connection is back, when that failure was only an offline refusal: the
 * change was never made, nothing waits to be sent and the person's text is still there (SI-11). A failure the server
 * gave stays.
 */
export function useClearWhenOnline(active: boolean, clear: () => void) {
  useEffect(() => {
    if (!active) return
    window.addEventListener('online', clear)
    return () => window.removeEventListener('online', clear)
  }, [active, clear])
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function OfflineWrites() {
  const { t } = useI18n()
  const open = useSyncExternalStore(subscribe, () => visible, () => false as const)
  useEffect(() => {
    setWriteBlocker(() => !navigator.onLine, () => show())
    // Back online the offline notice goes: it was about a change that was not made, and nothing is waiting to be sent.
    window.addEventListener('online', online)
    return () => {
      window.removeEventListener('online', online)
      setWriteBlocker(null)
      clearTimeout(timer)
      visible = false
      refused = false
    }
  }, [])
  return <div className="offline-write-notice" role="status" aria-live="polite">{open ? t(open) : ''}</div>
}
