import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'

const api = vi.hoisted(() => ({ me: vi.fn(), updateProfile: vi.fn() }))
vi.mock('../api', () => ({ api }))

import { StatusDialog } from './account'
import { I18nProvider } from '../i18n/I18nProvider'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u', displayName: 'Me', email: 'me@example.com' })
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('the status dialog (PFI-252)', () => {
  it('keeps what is being typed when the profile changes elsewhere', () => {
    const client = new QueryClient()
    const dialog = (text: string, emoji: string) => (
      <QueryClientProvider client={client}>
        <I18nProvider><StatusDialog open onClose={vi.fn()} displayName="Me" jobTitle="" timeZone="" statusEmoji={emoji} statusText={text} statusClearAt="" /></I18nProvider>
      </QueryClientProvider>
    )
    const view = render(dialog('Lunch', ''))
    const field = () => screen.getByRole('textbox', { name: /^Status text/ }) as HTMLInputElement
    fireEvent.change(field(), { target: { value: 'Back at two' } })
    view.rerender(dialog('In a meeting', '💬'))
    expect(field().value).toBe('Back at two')
    // What was not touched follows.
    expect((screen.getByRole('textbox', { name: /^Status(?! text)/ }) as HTMLInputElement).value).toBe('💬')
  })
})
