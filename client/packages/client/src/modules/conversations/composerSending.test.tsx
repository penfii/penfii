import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Composer } from './Composer'

vi.mock('../../api', () => ({ api: { me: vi.fn().mockResolvedValue({ id: 'u0' }), serverInfo: vi.fn().mockResolvedValue({ features: [], limits: {} }) } }))
import { renderWithProviders } from '../../test/renderWithProviders'

afterEach(cleanup)

describe('a second message while the first is on its way', () => {
  it('says that it is sending, and why pressing again did nothing', () => {
    localStorage.setItem('penfii.locale', 'en-US')
    const onSend = vi.fn().mockResolvedValue(true)
    renderWithProviders(<Composer value="second" onChange={() => undefined} onSend={onSend} messageBodyMaxBytes={10_000} busy label="message" workspaceId="w" />)
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeTruthy()
    expect(screen.queryByText(/still being sent/)).toBeNull()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'message' }), { key: 'Enter' })
    expect(screen.getByText(/still being sent/)).toBeTruthy()
    expect(onSend).not.toHaveBeenCalled()
  })
})
