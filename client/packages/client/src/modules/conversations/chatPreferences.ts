import { useCallback, useSyncExternalStore } from 'react'

/**
 * The two personal chat settings of Settings › Appearance (PFI-162, PFI-161). Both are kept per browser, under a
 * `penfii.*` key that is not a device key, so signing out or another person signing in clears them (app/userBoundary).
 * A change applies at once to every list and box on screen, and to other tabs. Where the browser keeps no storage the
 * choice holds for this page.
 */
function storedChoice<T extends string>(key: string, values: readonly T[], fallback: T) {
  const listeners = new Set<() => void>()
  let unstored: T | null = null

  function read(): T {
    try {
      const stored = window.localStorage.getItem(key)
      return values.find((value) => value === stored) ?? fallback
    } catch {
      return unstored ?? fallback
    }
  }
  function subscribe(listener: () => void) {
    listeners.add(listener)
    const fromOtherTab = (event: StorageEvent) => { if (event.key === key) listener() }
    window.addEventListener('storage', fromOtherTab)
    return () => {
      listeners.delete(listener)
      window.removeEventListener('storage', fromOtherTab)
    }
  }
  function write(next: T) {
    unstored = next
    try {
      window.localStorage.setItem(key, next)
    } catch {
      // No storage: `unstored` holds it.
    }
    listeners.forEach((listener) => listener())
  }
  return function useChoice(): [T, (next: T) => void] {
    const value = useSyncExternalStore(subscribe, read, () => fallback)
    const set = useCallback((next: T) => write(next), [])
    return [value, set]
  }
}

/** How a message row is laid out: with an avatar and a header line (basic), or on one line without an avatar (compact). */
export type ChatDensity = 'basic' | 'compact'
export const CHAT_DENSITIES: readonly ChatDensity[] = ['basic', 'compact']
export const useChatDensity = storedChoice<ChatDensity>('penfii.chat.density', CHAT_DENSITIES, 'basic')

/** Which key sends a chat message from a physical keyboard: Enter (Shift+Enter breaks the line) or Ctrl/⌘+Enter (Enter breaks the line). */
export type SendKey = 'enter' | 'mod-enter'
export const SEND_KEYS: readonly SendKey[] = ['enter', 'mod-enter']
export const useSendKey = storedChoice<SendKey>('penfii.chat.sendKey', SEND_KEYS, 'enter')
