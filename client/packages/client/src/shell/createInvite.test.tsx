import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ createInvitation: vi.fn(), listWorkspaces: vi.fn() }))
vi.mock('../api', () => ({ api }))

import { CreateProvider, useCreate } from './create'
import { renderWithProviders } from '../test/renderWithProviders'

function Opener() {
  const open = useCreate()
  return <button type="button" onClick={() => open('invite')}>open</button>
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.listWorkspaces.mockResolvedValue([])
  api.createInvitation.mockResolvedValue({ id: 'i', email: 'new@example.test', role: 'MEMBER', expiresAt: null, reissued: false, inviteLink: 'https://penfii.example.test/invite/t', emailStatus: 'SENT' })
  renderWithProviders(<CreateProvider workspaceId="w" space={undefined}><Opener /></CreateProvider>, { route: '/' })
})
afterEach(cleanup)

async function invite() {
  fireEvent.click(screen.getByRole('button', { name: 'open' }))
  fireEvent.change(await screen.findByLabelText(/^Email/), { target: { value: 'new@example.test' } })
  fireEvent.click(screen.getByRole('button', { name: 'Invite' }))
  await screen.findByText('Invitation created.')
}

describe('Inviting a member (board A2)', () => {
  it('puts the result where the form was, with the keyboard on Copy, and offers another invitation', async () => {
    await invite()
    expect(screen.queryByLabelText(/^Email/)).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy' }))
    fireEvent.click(screen.getByRole('button', { name: 'Invite another person' }))
    const email = screen.getByLabelText<HTMLInputElement>(/^Email/)
    expect(email.value).toBe('')
    expect(document.activeElement).toBe(email)
    expect(screen.queryByText('Invitation created.')).toBeNull()
  })

  it('says who will see the address before it is sent (PFI-234)', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    // UI-1-S-20: the line belongs to the address field, like the hints of the fields under it.
    expect(await screen.findByRole('textbox', { name: /Members of the workspace can see the invited address\./ })).toBeTruthy()
  })

  it('does not say it failed when the answer is lost, and says where to look; the address stays', async () => {
    api.createInvitation.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    fireEvent.change(await screen.findByLabelText(/^Email/), { target: { value: 'new@example.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }))
    expect(await screen.findByText(/we do not know whether the invitation was made\. Look in the list of invitations/)).toBeTruthy()
    expect(screen.getByLabelText<HTMLInputElement>(/^Email/).value).toBe('new@example.test')
  })

  it('closes from the result', async () => {
    await invite()
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
