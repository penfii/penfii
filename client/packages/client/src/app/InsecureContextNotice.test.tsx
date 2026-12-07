import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from './App'
import { HTTPS_GUIDE_URL, isSecureBrowserContext } from './InsecureContextNotice'

function setSecureContext(value: boolean) {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setSecureContext(true)
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

describe('the secure-context requirement', () => {
  it('reads the browser verdict, not the address', () => {
    expect(isSecureBrowserContext({ isSecureContext: true })).toBe(true)
    expect(isSecureBrowserContext({ isSecureContext: false })).toBe(false)
  })

  it('opens a notice instead of the app, and sends no request, where the page is not a secure context', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })))
    vi.stubGlobal('fetch', fetchMock)
    const register = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { register } })
    localStorage.setItem('penfii.locale', 'en-US')
    setSecureContext(false)
    render(<App />)
    const notice = await screen.findByRole('alert')
    expect(notice.textContent).toMatch(/cannot be used at this address/)
    expect(notice.textContent).toMatch(/https:\/\/penfii\.example\.com/)
    expect(screen.getByRole('link', { name: 'Read the HTTPS setup guide' }).getAttribute('href')).toBe(HTTPS_GUIDE_URL)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(register).not.toHaveBeenCalled()
  })

  it('does not show the notice in a secure context', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ code: 'unauthorized' }), { status: 401 }))))
    localStorage.setItem('penfii.locale', 'en-US')
    setSecureContext(true)
    render(<App />)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByText(/cannot be used at this address/)).toBeNull()
  })
})
