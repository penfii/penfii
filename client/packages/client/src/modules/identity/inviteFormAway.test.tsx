import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

// UI-3 L-1: the sign-up form and what is typed in it stay when a later read of the invitation gets no answer.
const api = vi.hoisted(() => ({
  previewInvitation: vi.fn(),
  me: vi.fn(),
  serverInfo: vi.fn(async () => ({})),
  authMethods: vi.fn(async () => ({ password: true, providers: [] })),
}))
vi.mock('../../api', () => ({ api }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { InviteForm } from './InviteForm'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('the invitation form while the server is away', () => {
  it('keeps what was typed', async () => {
    localStorage.setItem('penfii.locale', 'ko-KR')
    api.me.mockRejectedValue(new ApiError(401, 'unauthorized', 'no'))
    api.previewInvitation.mockResolvedValue({ email: 'new@example.test', workspaceName: 'W', role: 'MEMBER', accountExists: false })
    const { client } = renderWithProviders(<InviteForm token="t" />, { route: '/invite/t' })
    const name = await screen.findByLabelText('표시 이름')
    fireEvent.change(name, { target: { value: '새 사람' } })
    api.previewInvitation.mockRejectedValue(new ApiError(502, 'error', 'HTTP 502'))
    await act(async () => { await client.refetchQueries({ predicate: (query) => query.queryKey.includes('t') }) })
    await waitFor(() => expect(api.previewInvitation).toHaveBeenCalledTimes(2))
    expect(screen.getByLabelText('표시 이름')).toBe(name)
    expect((name as HTMLInputElement).value).toBe('새 사람')
  })
})
