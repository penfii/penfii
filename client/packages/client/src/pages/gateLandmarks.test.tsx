import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Whatever these pages ask the server on mount is answered with an empty object: only their structure is looked at.
vi.mock('../api', () => ({ api: new Proxy({}, { get: () => vi.fn().mockResolvedValue({}) }) }))

import { InvitePage } from './InvitePage'
import { ConfirmEmailPage, ForgotPasswordPage, ResetPasswordPage } from './PasswordResetPage'
import { renderWithProviders } from '../test/renderWithProviders'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

// The a11y re-measure (axe, region): the pages before sign-in had their form and text outside any landmark.
describe('the pages before sign-in', () => {
  it.each([
    ['the invitation', <InvitePage key="i" />, '/invite/abc', '/invite/:token'],
    ['asking for a reset mail', <ForgotPasswordPage key="f" />, '/forgot-password', '/forgot-password'],
    ['the reset link', <ResetPasswordPage key="r" />, '/reset-password', '/reset-password'],
  ] as const)('are one main landmark that holds the page: %s', async (_name, element, route, path) => {
    renderWithProviders(element, { route, path })
    const main = await screen.findByRole('main')
    expect(main.querySelector('.gate-panel')).not.toBeNull()
    // The sign-in page's own frame (UI-1 C-7), not a bare name and title beside the card.
    expect(main.querySelectorAll('.gate-story .pillar')).toHaveLength(3)
    expect(document.querySelectorAll('main, [role="main"]')).toHaveLength(1)
  })
})

it('does not call the page that confirms an address a password reset', async () => {
  renderWithProviders(<ConfirmEmailPage />, { route: '/confirm-email', path: '/confirm-email' })
  const main = await screen.findByRole('main')
  expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Confirm your e-mail address')
  expect(main.textContent).not.toContain('Reset your password')
})
