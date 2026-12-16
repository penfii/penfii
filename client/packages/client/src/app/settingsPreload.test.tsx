import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsHost } from './SettingsHost'

const original = Object.getOwnPropertyDescriptor(window, 'matchMedia')
afterEach(() => {
  cleanup()
  if (original) Object.defineProperty(window, 'matchMedia', original)
  else Reflect.deleteProperty(window, 'matchMedia')
})

function mockPhone(matches: boolean) {
  const list = { matches, addEventListener: vi.fn(), removeEventListener: vi.fn() }
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: vi.fn(() => list) })
}

function host(path: string, preloadModal: () => void) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <SettingsHost preloadModal={preloadModal} renderModal={() => <p>modal</p>}>
        <p>app</p>
      </SettingsHost>
    </MemoryRouter>,
  )
}

// PFI-088 finding: a phone on a settings address loads what the modal needs, so widening the window does not blank the app.
describe('SettingsHost preloads the settings modal', () => {
  it('on a phone at a settings address', () => {
    mockPhone(true)
    const preload = vi.fn()
    host('/w/w1/settings/account', preload)
    expect(preload).toHaveBeenCalledTimes(1)
  })

  it('not on a phone at another address, and not above the phone size, where the modal is already shown', () => {
    mockPhone(true)
    const elsewhere = vi.fn()
    host('/w/w1/inbox', elsewhere)
    expect(elsewhere).not.toHaveBeenCalled()
    cleanup()
    mockPhone(false)
    const desktop = vi.fn()
    expect(host('/w/w1/settings/account', desktop).getByText('modal')).toBeTruthy()
    expect(desktop).not.toHaveBeenCalled()
  })
})
