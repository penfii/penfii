import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ updateTeam: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ShortMarkdownEdit } from './ShortEdit'
import { TeamInfoForm } from '../spaces/TeamInfoForm'
import { I18nProvider } from '../../i18n/I18nProvider'

// PFI-106: a changed short field follows the existing draft-protection contract (the ticket description's): leaving the page by a
// link, Back or another route asks first; "keep editing" keeps the text, "discard" leaves; an unchanged field never asks.

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function mount(page: React.ReactNode) {
  const router = createMemoryRouter([
    { path: '/here', element: page },
    { path: '/elsewhere', element: <p>another page</p> },
  ], { initialEntries: ['/here'] })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><RouterProvider router={router} /></I18nProvider>
    </QueryClientProvider>,
  )
  return router
}

async function editor() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
    if (!found) throw new Error('editor not loaded')
    return found
  })
}

const team = (description: string | null) => ({ id: 't1', workspaceId: 'w', name: 'Platform', archivedAt: null, description, departmentId: null })

const shortEdit = <ShortMarkdownEdit value="Old goal" label="Goal" canEdit maxChars={500} save={vi.fn().mockResolvedValue(undefined)} errorText={() => 'x'} />
const teamForm = <TeamInfoForm workspaceId="w" team={team('Old')} />

describe.each([
  ['ShortMarkdownEdit', shortEdit, async (): Promise<void> => { fireEvent.click(await screen.findByRole('button', { name: 'Edit' })) }],
  ['TeamInfoForm', teamForm, async (): Promise<void> => undefined],
] as const)('%s keeps a changed text from being lost silently', (_name, page, open) => {
  it('asks before another route, keeps the text on "Keep editing" and leaves on "Discard"', async () => {
    const router = mount(page)
    await open()
    fireEvent.input(await editor(), { target: { value: 'Changed text' } })
    await act(() => router.navigate('/elsewhere'))
    expect(router.state.location.pathname).toBe('/here')
    await screen.findByRole('dialog', { name: 'Leave without saving?' })
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Leave without saving?' })).toBeNull())
    expect((await editor()).value).toBe('Changed text')
    await act(() => router.navigate('/elsewhere'))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'))
  })

  it('does not ask while the text is unchanged', async () => {
    const router = mount(page)
    await open()
    await editor()
    await act(() => router.navigate('/elsewhere'))
    expect(router.state.location.pathname).toBe('/elsewhere')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('has the browser ask before a reload while the text is changed, and not otherwise', async () => {
    mount(page)
    await open()
    const box = await editor()
    const reload = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(reload()).toBe(false)
    fireEvent.input(box, { target: { value: 'Changed text' } })
    await waitFor(() => expect(reload()).toBe(true))
  })
})
