import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ updateChannel: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import ChannelDescription from './ChannelDescription'
import { renderWithProviders } from '../../test/renderWithProviders'

const channel = (description: string | null) => ({ id: 'c1', workspaceId: 'w', name: 'ops', description, topic: null, visibility: 'PUBLIC', teamId: null, projectId: null, allowMemberInvites: false, archivedAt: null, role: 'MANAGER', unreadCount: 0 }) as never

async function editor() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
    if (!found) throw new Error('editor not loaded')
    return found
  })
}

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Channel description in the settings (PFI-106)', () => {
  it('shows the description for a reader and no Edit', async () => {
    renderWithProviders(<ChannelDescription channel={channel('Where **ops** talk')} canEdit={false} onChanged={() => undefined} reread={vi.fn()} />)
    expect((await screen.findByText('ops')).tagName).toBe('STRONG')
    expect(screen.queryByRole('button', { name: 'Edit description' })).toBeNull()
  })

  it('a manager edits it, the Markdown goes to the channel as written, and the list refreshes', async () => {
    api.updateChannel.mockResolvedValue(undefined)
    const changed = vi.fn()
    renderWithProviders(<ChannelDescription channel={channel(null)} canEdit onChanged={changed} reread={vi.fn()} />)
    expect((await screen.findByText('No description yet.')).tagName).toBe('P')
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    fireEvent.input(await editor(), { target: { value: 'Alerts:\n- *pager*\n- mail' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateChannel).toHaveBeenCalledWith('c1', { description: 'Alerts:\n- *pager*\n- mail', expected: { description: null } }))
    await waitFor(() => expect(changed).toHaveBeenCalled())
  })

  it('names the description when the server refuses it and keeps the text', async () => {
    api.updateChannel.mockRejectedValue(new ApiError(422, 'validation', 'description is invalid'))
    renderWithProviders(<ChannelDescription channel={channel('old')} canEdit onChanged={() => undefined} reread={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    fireEvent.input(await editor(), { target: { value: 'new' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/A description cannot contain control characters/)
    expect((await editor()).value).toBe('new')
  })
})
