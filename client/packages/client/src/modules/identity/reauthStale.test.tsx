import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api'
import { I18nProvider } from '../../i18n/I18nProvider'
import { useAuthRedirectError } from './ProviderButtons'
import { ReauthStale } from './ReauthStale'

function Address() {
  return <output>{useLocation().search}</output>
}

function open(hasPassword: boolean) {
  vi.spyOn(api, 'identities').mockResolvedValue({ items: [], hasPassword, providers: [] })
  render(
    <I18nProvider>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/account?tab=a&auth_error=reauth_stale']}>
          <ReauthStale />
          <Address />
        </MemoryRouter>
      </QueryClientProvider>
    </I18nProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('a provider reauthentication that proved nothing', () => {
  it('offers the password to a person who has one, and leaves the address clean when closed', async () => {
    open(true)
    expect(await screen.findByText('제공자에서 다시 로그인하지 않았습니다. 다시 로그인한 뒤 시도하거나 비밀번호를 쓰세요.')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '닫기' }).at(-1)!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('status').textContent).toBe('?tab=a')
  })

  it('does not speak of a password to a person without one', async () => {
    open(false)
    expect(await screen.findByText('제공자에서 다시 로그인하지 않았습니다. 다시 로그인한 뒤 시도하세요.')).toBeTruthy()
  })
})

function RedirectError() {
  return <output>{useAuthRedirectError() ?? 'none'}</output>
}

describe('a page that shows redirect errors', () => {
  it('adds no general provider error beside the notice', () => {
    window.history.replaceState(null, '', '/invite/t?auth_error=reauth_stale')
    render(<I18nProvider><RedirectError /></I18nProvider>)
    expect(screen.getByRole('status').textContent).toBe('none')
    window.history.replaceState(null, '', '/')
  })
})
