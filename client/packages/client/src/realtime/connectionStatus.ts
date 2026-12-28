import { useSyncExternalStore } from 'react'

/**
 * Whether the screen may be behind, said once for the whole app: from the browser's own `online` and the personal notice
 * socket (not each screen's socket, which would be noise). A short break shows nothing.
 */
export type ConnectionState = 'ok' | 'offline' | 'reconnecting' | 'restored'

export const RECONNECTING_AFTER_MS = 5_000
export const RESTORED_FOR_MS = 4_000

const listeners = new Set<() => void>()
let state: ConnectionState = 'ok'
/** Someone is signed in: without that there is no notice socket, and nothing is said. */
let watching = false
let socketIsDown = false
let downLong = false
/** A break was shown, so its end is said too. */
let shown = false
let downTimer = 0
let restoredTimer = 0

function publish(next: ConnectionState) {
  if (next === state) return
  state = next
  for (const listener of [...listeners]) listener()
}

function update() {
  const offline = navigator.onLine === false
  const broken: ConnectionState | null = !watching ? null : offline ? 'offline' : downLong || (shown && socketIsDown) ? 'reconnecting' : null
  if (broken) {
    shown = true
    window.clearTimeout(restoredTimer)
    restoredTimer = 0
    publish(broken)
    return
  }
  if (!watching || !shown || socketIsDown) {
    publish('ok')
    return
  }
  if (restoredTimer) return
  publish('restored')
  restoredTimer = window.setTimeout(() => {
    restoredTimer = 0
    shown = false
    publish('ok')
  }, RESTORED_FOR_MS)
}

export function connectionDown(): void {
  if (!watching || socketIsDown) return
  socketIsDown = true
  downTimer = window.setTimeout(() => {
    downLong = true
    update()
  }, RECONNECTING_AFTER_MS)
  update()
}

export function connectionReady(): void {
  window.clearTimeout(downTimer)
  socketIsDown = false
  downLong = false
  update()
}

/** Watches until the returned function is called (the person signed out, or the shell is gone). */
export function watchConnection(): () => void {
  watching = true
  window.addEventListener('online', update)
  window.addEventListener('offline', update)
  update()
  return () => {
    watching = false
    socketIsDown = false
    downLong = false
    shown = false
    window.clearTimeout(downTimer)
    window.clearTimeout(restoredTimer)
    restoredTimer = 0
    window.removeEventListener('online', update)
    window.removeEventListener('offline', update)
    publish('ok')
  }
}

export const connectionState = () => state

export function useConnectionState(): ConnectionState {
  return useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }, connectionState, () => 'ok')
}
