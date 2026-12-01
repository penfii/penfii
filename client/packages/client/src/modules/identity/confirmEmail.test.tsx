import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { ApiError } from '@penfii/api-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ confirmEmailChange: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ConfirmEmailForm } from './ConfirmEmail'
import { I18nProvider } from '../../i18n/I18nProvider'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.resetAllMocks()
})

/** Mounted as the app mounts it: StrictMode outermost, which runs effects twice in development. */
function openLink(token: string) {
  window.history.replaceState(null, '', `/confirm-email#${token}`)
  return render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <MemoryRouter initialEntries={['/confirm-email']}>
            <ConfirmEmailForm />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>
    </StrictMode>,
  )
}

function deferred() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('the e-mail confirmation page', () => {
  it('sends the single-use token once, even when React runs the effect twice', async () => {
    // A second request with the same token would be answered as used.
    api.confirmEmailChange
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new ApiError(409, 'email_change_token_invalid', 'invalid'))
    openLink('token-once')
    expect(await screen.findByText(/The address was confirmed/)).toBeTruthy()
    expect(api.confirmEmailChange).toHaveBeenCalledTimes(1)
    expect(api.confirmEmailChange).toHaveBeenCalledWith('token-once')
    // The token is gone from the address bar.
    expect(window.location.hash).toBe('')
  })

  it('offers to try again after a temporary failure and confirms with the token it kept', async () => {
    api.confirmEmailChange
      .mockRejectedValueOnce(new ApiError(503, 'db_unavailable', 'down'))
      .mockResolvedValueOnce(undefined)
    openLink('token-retry')
    expect(await screen.findByText(/could not be confirmed right now/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/The address was confirmed/)).toBeTruthy()
    expect(api.confirmEmailChange).toHaveBeenCalledTimes(2)
    expect(api.confirmEmailChange).toHaveBeenLastCalledWith('token-retry')
  })

  it.each([
    ['no answer from the network', new TypeError('Failed to fetch')],
    ['too many requests', new ApiError(429, 'rate_limited', 'slow down')],
    ['a server error', new ApiError(500, 'internal', 'boom')],
    ['a blocked write while offline', new ApiError(0, 'offline', 'offline')],
  ])('treats %s as temporary', async (_label, error) => {
    api.confirmEmailChange.mockRejectedValueOnce(error)
    openLink('token-temporary')
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it.each([
    ['a used, replaced or expired token', new ApiError(409, 'email_change_token_invalid', 'invalid'), /no longer works/],
    ['an address another account took', new ApiError(409, 'account_exists', 'taken'), /taken by another account/],
    ['another client error', new ApiError(400, 'invalid_request', 'bad'), /no longer works/],
  ])('shows %s as final, without a retry', async (_label, error, text) => {
    api.confirmEmailChange.mockRejectedValueOnce(error)
    openLink('token-final')
    expect(await screen.findByText(text)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(api.confirmEmailChange).toHaveBeenCalledTimes(1)
  })

  it('does not guess a success when the answer was lost: the retry reads the server answer', async () => {
    // The first request reached the server and used the token, but its answer never came back.
    api.confirmEmailChange
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new ApiError(409, 'email_change_token_invalid', 'invalid'))
    openLink('token-lost')
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/no longer works/)).toBeTruthy()
    expect(screen.queryByText(/The address was confirmed/)).toBeNull()
  })

  it('opens the same link again after a failure with a new request instead of the failed one', async () => {
    api.confirmEmailChange.mockRejectedValueOnce(new ApiError(503, 'db_unavailable', 'down')).mockResolvedValueOnce(undefined)
    const first = openLink('token-again')
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
    first.unmount()
    // The same module instance, the same token: a second opening of the link.
    openLink('token-again')
    expect(await screen.findByText(/The address was confirmed/)).toBeTruthy()
    expect(api.confirmEmailChange).toHaveBeenCalledTimes(2)
  })

  it('shares the request on the wire with a remount and drops a late answer for a page that is gone', async () => {
    const wire = deferred()
    api.confirmEmailChange.mockReturnValueOnce(wire.promise)
    const first = openLink('token-shared')
    first.unmount()
    openLink('token-shared')
    expect(api.confirmEmailChange).toHaveBeenCalledTimes(1)
    await act(async () => {
      wire.resolve()
      await wire.promise
    })
    expect(await screen.findByText(/The address was confirmed/)).toBeTruthy()
    // Settled, the entry is gone: the same token opened again is a new request.
    api.confirmEmailChange.mockRejectedValueOnce(new ApiError(409, 'email_change_token_invalid', 'invalid'))
    cleanup()
    openLink('token-shared')
    expect(await screen.findByText(/no longer works/)).toBeTruthy()
    expect(api.confirmEmailChange).toHaveBeenCalledTimes(2)
  })

  it('keeps the success shown when the page renders again', async () => {
    api.confirmEmailChange.mockResolvedValueOnce(undefined).mockRejectedValue(new ApiError(409, 'email_change_token_invalid', 'invalid'))
    const view = openLink('token-stays')
    expect(await screen.findByText(/The address was confirmed/)).toBeTruthy()
    view.rerender(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <I18nProvider>
            <MemoryRouter initialEntries={['/confirm-email']}>
              <ConfirmEmailForm />
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>
      </StrictMode>,
    )
    expect(screen.getByText(/The address was confirmed/)).toBeTruthy()
    expect(api.confirmEmailChange).toHaveBeenCalledTimes(1)
  })
})
