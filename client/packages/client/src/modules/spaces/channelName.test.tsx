// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import type { Channel } from '@penfii/contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../../test/renderWithProviders'
import ChannelName from './ChannelName'

const api = vi.hoisted(() => ({ me: vi.fn(), updateChannel: vi.fn() }))
vi.mock('../../api', () => ({ api }))
afterEach(() => { cleanup(); vi.clearAllMocks() })

const channel = { id: 'c', name: 'payments' } as Channel
const mount = () => renderWithProviders(<ChannelName channel={channel} onChanged={() => undefined} reread={() => Promise.resolve()} />, { route: '/' })

describe('renaming a channel (PFI-360)', () => {
  it('sends the name it was filled from, and keeps a refused name in the box with the reason', async () => {
    api.updateChannel.mockRejectedValue(new ApiError(409, 'channel_name_taken', 'x'))
    mount()
    const box = screen.getByRole('textbox') as HTMLInputElement
    expect(screen.queryByRole('button', { name: '이름 저장' })).toBeNull()
    fireEvent.change(box, { target: { value: ' incidents ' } })
    fireEvent.click(screen.getByRole('button', { name: '이름 저장' }))
    expect(await screen.findByText('같은 곳에 같은 이름의 채널이 있습니다.')).toBeTruthy()
    expect(box.value).toBe(' incidents ')
    await waitFor(() => expect(document.activeElement).toBe(box))
    expect(api.updateChannel).toHaveBeenCalledWith('c', { name: 'incidents', expected: { name: 'payments' } })
  })

  it('does not pull back a person who has moved on while a slow save was under way', async () => {
    let refuse: (reason: unknown) => void = () => undefined
    api.updateChannel.mockReturnValue(new Promise((_resolve, reject) => { refuse = reject }))
    mount()
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'incidents' } })
    fireEvent.click(screen.getByRole('button', { name: '이름 저장' }))
    const elsewhere = document.body.appendChild(document.createElement('input'))
    elsewhere.focus()
    refuse(new ApiError(409, 'channel_name_taken', 'x'))
    expect(await screen.findByText('같은 곳에 같은 이름의 채널이 있습니다.')).toBeTruthy()
    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })
})
