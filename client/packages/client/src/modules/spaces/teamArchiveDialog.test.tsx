import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ listTeamProjects: vi.fn(), listInvitations: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TeamArchiveSection } from './TeamArchiveSection'
import { renderWithProviders } from '../../test/renderWithProviders'
import { queryKeys } from '../../data/queryKeys'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) { this.removeAttribute('open') }
  api.listTeamProjects.mockResolvedValue([])
  api.listInvitations.mockResolvedValue([])
})
afterEach(cleanup)

describe('the question before a Team is archived', () => {
  it('draws no empty brackets for a Team with no Projects', async () => {
    const { client } = renderWithProviders(
      <TeamArchiveSection workspaceId="w" team={{ id: 't', workspaceId: 'w', name: 'Core' } as never} canArchive channelCount={0} memberCount={0} />,
      { route: '/w/w', path: '/w/:workspaceId' },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    await screen.findByText(/0 pending invitations/)
    await waitFor(() => expect(client.getQueryData(queryKeys.teamProjects('w', 't'))).toEqual([]))
    expect(document.body.textContent).not.toContain('()')
  })
})
