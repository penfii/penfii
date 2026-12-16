// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { followSystemTheme, saveTheme, THEME_KEY } from './theme'

// The system's light/dark setting, changed by the test.
let systemDark = false
const listeners = new Set<() => void>()
const original = Object.getOwnPropertyDescriptor(window, 'matchMedia')

function setSystem(dark: boolean) {
  systemDark = dark
  for (const listener of listeners) listener()
}

const shown = () => document.documentElement.dataset.theme ?? 'light'

beforeEach(() => {
  systemDark = false
  listeners.clear()
  localStorage.removeItem(THEME_KEY)
  delete document.documentElement.dataset.theme
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: () => ({
      get matches() { return systemDark },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }),
  })
})

afterEach(() => {
  if (original) Object.defineProperty(window, 'matchMedia', original)
  else Reflect.deleteProperty(window, 'matchMedia')
})

describe('the theme and the system setting', () => {
  it('keeps Light or Dark chosen after the page loaded when the system setting changes', () => {
    const stop = followSystemTheme()
    setSystem(true)
    expect(shown()).toBe('dark')
    saveTheme('light')
    expect(shown()).toBe('light')
    setSystem(false)
    setSystem(true)
    expect(shown()).toBe('light')
    saveTheme('dark')
    setSystem(false)
    expect(shown()).toBe('dark')
    stop()
  })

  it('follows the system once "Use system setting" is chosen, though the page loaded with Light', () => {
    localStorage.setItem(THEME_KEY, 'light')
    const stop = followSystemTheme()
    setSystem(true)
    expect(shown()).toBe('light')
    saveTheme('system')
    expect(shown()).toBe('dark')
    setSystem(false)
    expect(shown()).toBe('light')
    stop()
    expect(listeners.size).toBe(0)
  })
})
