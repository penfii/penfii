import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ me: vi.fn() }))
vi.mock('../api', () => ({ api }))

import { I18nProvider } from '../i18n/I18nProvider'
import { RequireAuth } from './RequireAuth'

// ops 3-O-3: a reload while the server restarts says so and asks again by itself.
const SENTENCE = 'The server is not answering. Try again in a moment'
const gateway = () => new ApiError(502, 'error', 'HTTP 502')

let visibility: DocumentVisibilityState = 'visible'
const shown = (state: DocumentVisibilityState) => {
  visibility = state
  document.dispatchEvent(new Event('visibilitychange'))
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <I18nProvider>
        <MemoryRouter initialEntries={['/w/w']}>
          <RequireAuth><p>the page</p></RequireAuth>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  localStorage.setItem('penfii.locale', 'en-US')
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  api.me.mockReset()
  visibility = 'visible'
  localStorage.clear()
  sessionStorage.clear()
})

describe('the first read while the server does not answer', () => {
  it('says so in words and asks again with a growing pause, at most half a minute', async () => {
    api.me.mockRejectedValue(gateway())
    open()
    await pass(0)
    expect(screen.getByText(SENTENCE)).toBeTruthy()
    expect(screen.queryByText('HTTP 502')).toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    // In short steps: React draws the failure, and plans the next ask, between them.
    const at = [0]
    for (let elapsed = 100; elapsed <= 93_000; elapsed += 100) {
      await pass(100)
      while (at.length < api.me.mock.calls.length) at.push(elapsed)
    }
    const gaps = at.slice(1).map((time, index) => time - at[index]!)
    expect(gaps.map((gap) => Math.round(gap / 1000))).toEqual([2, 4, 8, 16, 30, 30])
    expect(screen.getByText(SENTENCE)).toBeTruthy()
  })

  it('keeps the sentence while an ask is under way, and opens the page at the first answer', async () => {
    let answer: (me: unknown) => void = () => undefined
    api.me.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    open()
    await pass(0)
    await pass(2_000)
    expect(api.me).toHaveBeenCalledTimes(2)
    expect(screen.getByText(SENTENCE)).toBeTruthy()
    await act(async () => answer({ id: 'me', displayName: 'Me' }))
    await pass(0)
    expect(screen.getByText('the page')).toBeTruthy()
    await pass(120_000)
    expect(api.me).toHaveBeenCalledTimes(2)
  })

  it('does not ask while the page is hidden', async () => {
    api.me.mockRejectedValue(gateway())
    open()
    await pass(0)
    act(() => shown('hidden'))
    await pass(120_000)
    expect(api.me).toHaveBeenCalledTimes(1)
    act(() => shown('visible'))
    await pass(2_000)
    expect(api.me).toHaveBeenCalledTimes(2)
  })

  it('still asks at once on Try again', async () => {
    api.me.mockRejectedValue(gateway())
    open()
    await pass(0)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await pass(0)
    expect(api.me).toHaveBeenCalledTimes(2)
  })

  it('does not ask again by itself after a 4xx: that is an answer', async () => {
    api.me.mockRejectedValue(new ApiError(403, 'forbidden', 'Not for you'))
    open()
    await pass(0)
    await pass(120_000)
    expect(screen.getByText('Not for you')).toBeTruthy()
    expect(screen.queryByText(SENTENCE)).toBeNull()
    expect(api.me).toHaveBeenCalledTimes(1)
  })
})

// UI-3 L-1: once the person is known, a server that stops answering takes nothing off the screen.
describe('a later read of the person while a page is open', () => {
  function withClient() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <MemoryRouter initialEntries={['/w/w']}>
            <RequireAuth><input aria-label="draft" /></RequireAuth>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
    return { client, view }
  }

  it.each([
    ['a 502', gateway()],
    ['no answer', new TypeError('Failed to fetch')],
    ['a 429', new ApiError(429, 'rate_limited', 'Too many')],
  ])('keeps the page and what is typed in it after %s, and asks again after no answer', async (_name, failure) => {
    api.me.mockResolvedValueOnce({ id: 'me', displayName: 'Me' })
    const { client } = withClient()
    await pass(0)
    await pass(0)
    const field = screen.getByRole('textbox', { name: 'draft' })
    fireEvent.change(field, { target: { value: 'not saved yet' } })
    api.me.mockRejectedValue(failure)
    await act(async () => { void client.invalidateQueries() })
    await pass(100)
    expect(api.me).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('textbox', { name: 'draft' })).toBe(field)
    expect((field as HTMLInputElement).value).toBe('not saved yet')
    expect(screen.queryByText(SENTENCE)).toBeNull()
    await pass(2_100)
    expect(api.me).toHaveBeenCalledTimes(failure instanceof ApiError && failure.status < 500 ? 2 : 3)
    expect(screen.getByRole('textbox', { name: 'draft' })).toBe(field)
  })

  it('still ends the page when the session has ended', async () => {
    api.me.mockResolvedValueOnce({ id: 'me', displayName: 'Me' })
    const { client } = withClient()
    await pass(0)
    await pass(0)
    api.me.mockRejectedValue(new ApiError(401, 'unauthorized', 'no'))
    await act(async () => { void client.invalidateQueries() })
    await pass(100)
    expect(screen.queryByRole('textbox', { name: 'draft' })).toBeNull()
  })
})
