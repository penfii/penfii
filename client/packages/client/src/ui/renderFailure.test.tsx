import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useOpenEdit } from '../app/openEdits'
import { I18nProvider } from '../i18n/I18nProvider'
import { RenderBoundary, RenderFailure } from './RenderBoundary'

// PFI-243 B: after an upgrade a tab that stayed open cannot load the screens it had not opened yet. The failure screen
// compares the entry script the server names now with the one this page runs.

const UPDATED = 'Penfii has been updated. Reload to go on, and reload your other open Penfii tabs too.'
const UNREACHABLE = /Penfii could not be reached to find out why/
const PLAIN = 'This screen could not be shown. Reload the page.'
const index = (script: string) => `<!doctype html><html><head><script type="module" crossorigin src="${script}"></script></head><body></body></html>`

let running: HTMLScriptElement
const fetched = vi.fn()

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  running = document.createElement('script')
  running.type = 'module'
  running.setAttribute('src', '/assets/index-old.js')
  document.head.appendChild(running)
  vi.stubGlobal('fetch', fetched)
  fetched.mockReset()
})
afterEach(() => {
  cleanup()
  running.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const show = (extra?: React.ReactNode) => render(<I18nProvider><RenderFailure />{extra}</I18nProvider>)

describe('the failure screen', () => {
  it('says Penfii was updated when the server names another entry script', async () => {
    fetched.mockResolvedValue(new Response(index('/assets/index-new.js')))
    show()
    expect(await screen.findByText(UPDATED)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
    expect(fetched).toHaveBeenCalledWith('/', expect.objectContaining({ cache: 'no-store' }))
  })

  it('keeps the plain sentence when the server names the same script', async () => {
    fetched.mockResolvedValue(new Response(index('/assets/index-old.js')))
    show()
    await vi.waitFor(() => expect(fetched).toHaveBeenCalled())
    await new Promise((done) => setTimeout(done, 0))
    expect(screen.getByText(PLAIN)).toBeTruthy()
  })

  it.each([
    ['a refused answer', () => Promise.resolve(new Response(index('/assets/index-new.js'), { status: 502 }))],
    ['a page without the script, as a sign-in proxy sends', () => Promise.resolve(new Response('<html><body>Sign in to the network</body></html>'))],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('does not take %s for an update', async (_name, answer) => {
    fetched.mockImplementation(answer)
    show()
    expect(await screen.findByText(UNREACHABLE)).toBeTruthy()
    expect(screen.queryByText(UPDATED)).toBeNull()
  })

  it('gives up on a server that does not answer within five seconds', async () => {
    vi.useFakeTimers()
    fetched.mockImplementation((_url: string, init: RequestInit) => new Promise((_done, fail) => { init.signal!.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError'))) }))
    show()
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(screen.getByText(UNREACHABLE)).toBeTruthy()
  })

  it('warns before a reload that would lose unsaved changes', async () => {
    fetched.mockResolvedValue(new Response(index('/assets/index-new.js')))
    function Edited() {
      useOpenEdit(true)
      return null
    }
    show(<Edited />)
    fireEvent.click(await screen.findByRole('button', { name: 'Reload' }))
    expect(screen.getByText('Unsaved changes on this screen may be lost.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reload anyway' })).toBeTruthy()
  })
})

describe('a boundary with a frame of its own', () => {
  it('draws the fallback it is given', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    function Broken(): never {
      throw new Error('chunk did not load')
    }
    render(<I18nProvider><RenderBoundary resetKey="a" fallback={<button type="button">Close panel</button>}><Broken /></RenderBoundary></I18nProvider>)
    expect(screen.getByRole('button', { name: 'Close panel' })).toBeTruthy()
    vi.restoreAllMocks()
  })
})
