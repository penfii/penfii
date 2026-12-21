import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Space } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), getServerInfo: vi.fn(), getDraft: vi.fn(), saveDraft: vi.fn(), deleteDraft: vi.fn(), sendMessage: vi.fn() }))
vi.mock('../api', () => ({ api }))
vi.mock('../modules/conversations', () => ({
  Composer: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => createElement('textarea', { 'aria-label': 'composer', value, onChange: (event: { target: { value: string } }) => onChange(event.target.value) }),
  ConversationLiveProvider: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  ThreadPanel: () => null,
  Timeline: () => null,
  useOutboundMessage: () => ({ send: vi.fn(), pending: [], retry: vi.fn(), discard: vi.fn() }),
}))

import { ConversationPane } from './ConversationPane'
import { I18nProvider } from '../i18n/I18nProvider'

const space = { teams: [], projects: [], channels: [], dms: [{ id: 'conv', conversationId: 'conv', workspaceId: 'w', memberIds: ['u', 'a1'], peers: [], unreadCount: 0 }] } as unknown as Space

function mount(state: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <I18nProvider>
        <MemoryRouter initialEntries={[{ pathname: '/w/w/c/conv', state }]}>
          <ConversationPane workspaceId="w" conversationId="conv" threadRootId={null} currentUserId="u" names={{}} showDmWarning={false} heading="Ada" threadBase="/w/w/c/conv" />
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue(space)
  api.getServerInfo.mockResolvedValue({ limits: { messageBodyMaxBytes: 65536 } })
  api.getDraft.mockResolvedValue(null)
  api.saveDraft.mockResolvedValue({})
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('A DM opened from the access guide (PFI-171)', () => {
  it('puts the sentence into the empty composer, says so above it, and sends nothing', async () => {
    mount({ prefill: "I would like to ask how to join the 'Apollo' Project. ", joinNotice: 'inserted' })
    const box = (await screen.findByLabelText('composer')) as HTMLTextAreaElement
    await waitFor(() => expect(box.value).toBe("I would like to ask how to join the 'Apollo' Project. "))
    expect(screen.getByText(/A sentence asking about joining the Project was put in/)).toBeTruthy()
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  it('leaves a draft already there alone and says so', async () => {
    api.getDraft.mockResolvedValue({ payload: { body: 'half a thought' } })
    mount({ joinNotice: 'kept' })
    const box = (await screen.findByLabelText('composer')) as HTMLTextAreaElement
    await waitFor(() => expect(box.value).toBe('half a thought'))
    expect(screen.getByText(/You had a draft here, so no sentence was added/)).toBeTruthy()
  })

  it('lets the person dismiss the notice, and shows none for an ordinary visit', async () => {
    mount({ prefill: 'Hello ', joinNotice: 'inserted' })
    await screen.findByText(/A sentence asking about joining/)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText(/A sentence asking about joining/)).toBeNull()
    cleanup()
    mount(null)
    await screen.findByLabelText('composer')
    expect(screen.queryByRole('status')).toBeNull()
  })
})
