import { useCallback, useSyncExternalStore } from 'react'

/**
 * Whether the short writing boxes (messages, thread replies, comments, message edits) show Write/Preview and the
 * formatting toolbar (M47). One choice for all of them, remembered per browser: every box on screen follows a change at
 * once, and so does another tab. Folded unless the person opened it.
 */
const KEY = 'penfii.editor.formatOpen'
const listeners = new Set<() => void>()

/** Only when the browser keeps no storage for this page (some private modes): the choice holds for this page. */
let unstored = false

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === '1'
  } catch {
    return unstored
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  const fromOtherTab = (event: StorageEvent) => { if (event.key === KEY) listener() }
  window.addEventListener('storage', fromOtherTab)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', fromOtherTab)
  }
}

export function useFormatOpen(): [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(subscribe, read, () => false)
  const set = useCallback((next: boolean) => {
    unstored = next
    try {
      window.localStorage.setItem(KEY, next ? '1' : '0')
    } catch {
      // No storage: `unstored` holds it.
    }
    listeners.forEach((listener) => listener())
  }, [])
  return [open, set]
}

