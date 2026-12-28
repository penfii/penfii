import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectionDown, connectionReady, connectionState, watchConnection } from './connectionStatus'

let online = true
const browser = (value: boolean) => {
  online = value
  window.dispatchEvent(new Event(value ? 'online' : 'offline'))
}
let stop: () => void

beforeEach(() => {
  vi.useFakeTimers()
  online = true
  const events = new EventTarget()
  vi.stubGlobal('window', Object.assign(events, { setTimeout, clearTimeout }))
  vi.stubGlobal('navigator', { get onLine() { return online } })
  stop = watchConnection()
})
afterEach(() => {
  stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('the connection state (PFI-267)', () => {
  it('says offline at once, and that the connection is back for a while', () => {
    browser(false)
    expect(connectionState()).toBe('offline')
    browser(true)
    expect(connectionState()).toBe('restored')
    vi.advanceTimersByTime(4_000)
    expect(connectionState()).toBe('ok')
  })

  it('says nothing of a socket that was down for less than five seconds', () => {
    connectionDown()
    vi.advanceTimersByTime(4_900)
    expect(connectionState()).toBe('ok')
    connectionReady()
    vi.advanceTimersByTime(10_000)
    expect(connectionState()).toBe('ok')
  })

  it('says reconnecting after five seconds, counted from the first failure, then restored, then nothing', () => {
    connectionDown()
    vi.advanceTimersByTime(3_000)
    connectionDown()
    vi.advanceTimersByTime(2_000)
    expect(connectionState()).toBe('reconnecting')
    connectionReady()
    expect(connectionState()).toBe('restored')
    vi.advanceTimersByTime(3_999)
    expect(connectionState()).toBe('restored')
    vi.advanceTimersByTime(1)
    expect(connectionState()).toBe('ok')
  })

  it('goes from offline to reconnecting when the browser is back and the server is not', () => {
    connectionDown()
    browser(false)
    vi.advanceTimersByTime(6_000)
    browser(true)
    expect(connectionState()).toBe('reconnecting')
    connectionReady()
    expect(connectionState()).toBe('restored')
  })

  it('says nothing when nobody is signed in', () => {
    connectionDown()
    vi.advanceTimersByTime(6_000)
    stop()
    expect(connectionState()).toBe('ok')
    browser(false)
    connectionDown()
    vi.advanceTimersByTime(6_000)
    expect(connectionState()).toBe('ok')
  })
})
