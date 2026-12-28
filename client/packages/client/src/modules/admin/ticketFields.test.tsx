import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { createQueryClient } from '../../data/queryClient'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ listWorkspaces: vi.fn(), getTicketFieldSettings: vi.fn(), putTicketFieldSettings: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TicketFieldsSection } from './TicketFieldsSection'
import { WorkspaceAdmin } from './WorkspaceAdmin'
import { queryKeys } from '../../data/queryKeys'
import { QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { I18nProvider } from '../../i18n/I18nProvider'
import { renderWithProviders } from '../../test/renderWithProviders'

const field = (key: string, visible = true, locked = false) => ({ key, visible, locked })
const settings = (version = 0) => ({
  version,
  groups: [
    { key: 'basic', fields: [field('status', true, true), field('type'), field('priority'), field('labels')] },
    { key: 'stakeholders', fields: [field('creator'), field('requester'), field('assignee'), field('watchers')] },
    { key: 'planning', fields: [field('dueOn'), field('estimate'), field('schedule'), field('sprint'), field('milestones')] },
    { key: 'record', fields: [field('createdAt'), field('updatedAt')] },
  ],
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getTicketFieldSettings.mockReset().mockResolvedValue(settings())
  api.putTicketFieldSettings.mockReset()
})
afterEach(cleanup)

describe('Ticket fields settings', () => {
  it('locks the status, reorders with the keyboard-reachable buttons and saves hide and order together', async () => {
    api.putTicketFieldSettings.mockImplementation(async (_w: string, version: number, groups: unknown) => ({ ...settings(version + 1), groups }))
    renderWithProviders(<TicketFieldsSection workspaceId="w" />)
    const status = (await screen.findByLabelText('Show Status')) as HTMLInputElement
    expect(status.disabled).toBe(true)
    expect(status.checked).toBe(true)
    expect((screen.getByLabelText('Move Type up') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByLabelText('Move Status up') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByLabelText('Move Requester up'))
    fireEvent.click(screen.getByLabelText('Show Watchers'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.putTicketFieldSettings).toHaveBeenCalledTimes(1))
    const [workspace, version, groups] = api.putTicketFieldSettings.mock.calls[0]!
    expect(workspace).toBe('w')
    expect(version).toBe(0)
    const stakeholders = groups.find((group: { key: string }) => group.key === 'stakeholders')
    expect(stakeholders.fields.map((item: { key: string; visible: boolean }) => `${item.key}:${item.visible}`)).toEqual(['requester:true', 'creator:true', 'assignee:true', 'watchers:false'])
    expect(await screen.findByText('Saved.')).toBeTruthy()
  })

  it('reloads the latest settings and says so when someone saved first', async () => {
    api.putTicketFieldSettings.mockRejectedValue(new ApiError(409, 'version_conflict', 'stale'))
    renderWithProviders(<TicketFieldsSection workspaceId="w" />)
    fireEvent.click(await screen.findByLabelText('Show Labels'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    await waitFor(() => expect(api.getTicketFieldSettings.mock.calls.length).toBeGreaterThan(1))
  })
})

describe('ticket fields that may no longer be read (PFI-241)', () => {
  it('are not left on screen from the copy kept for editing', async () => {
    const client = createQueryClient()
    renderWithProviders(<TicketFieldsSection workspaceId="w" />, { client })
    expect(await screen.findByLabelText('Show Type')).toBeTruthy()
    api.getTicketFieldSettings.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    await act(async () => { await client.invalidateQueries(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByRole('checkbox')).toBeNull()
    // Asked again, the answer still on the wire: the old list does not come back meanwhile.
    api.getTicketFieldSettings.mockReturnValue(new Promise(() => undefined))
    await act(async () => { void client.refetchQueries(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByRole('checkbox')).toBeNull()
    // Access is back: the list is read and shown again.
    api.getTicketFieldSettings.mockResolvedValue(settings(1))
    await act(async () => { await client.cancelQueries(); await client.refetchQueries(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(await screen.findByLabelText('Show Type')).toBeTruthy()
  })

  it('keeps the edited order when someone else saves, sends the version it started from, and keeps their other group', async () => {
    api.putTicketFieldSettings.mockRejectedValue(new ApiError(409, 'version_conflict', 'stale'))
    const { client } = renderWithProviders(<TicketFieldsSection workspaceId="w" />)
    fireEvent.click(await screen.findByLabelText('Show Labels'))
    const theirs = settings(2)
    theirs.groups[3]!.fields[1] = field('updatedAt', false)
    api.getTicketFieldSettings.mockResolvedValue(theirs)
    await act(() => client.invalidateQueries())
    expect(await screen.findByText('This was changed elsewhere.')).toBeTruthy()
    expect((screen.getByLabelText('Show Labels') as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.putTicketFieldSettings).toHaveBeenCalledTimes(1))
    expect(api.putTicketFieldSettings.mock.calls[0]![1]).toBe(0)
    fireEvent.click(await screen.findByRole('button', { name: 'Apply my changes to the latest' }))
    expect(await screen.findByText(/Check them, then save/)).toBeTruthy()
    expect((screen.getByLabelText('Show Labels') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('Show Updated') as HTMLInputElement).checked).toBe(false)
  })
})

describe('Workspace administration around the fields', () => {
  it('keeps the edited fields when a later read of the Workspace list fails for a while', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'Acme', role: 'OWNER', timeZone: 'UTC' }])
    const { client } = renderWithProviders(<WorkspaceAdmin workspaceId="w" section="ticketFields" embedded />, { route: '/w/w/settings/admin/ticket-fields' })
    const labels = (await screen.findByLabelText('Show Labels')) as HTMLInputElement
    fireEvent.click(labels)
    api.listWorkspaces.mockRejectedValue(new ApiError(500, 'internal', 'x'))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.workspaces }))
    await act(() => new Promise((done) => setTimeout(done, 0)))
    expect(screen.getByLabelText('Show Labels')).toBe(labels)
    expect(labels.checked).toBe(false)
  })
})

describe('leaving the Ticket fields with an unsaved change (PFI-258)', () => {
  it('asks first, keeps the change on "keep editing", and leaves freely once it is taken back', async () => {
    const router = createMemoryRouter(
      [{ path: '/fields', element: <TicketFieldsSection workspaceId="w" /> }, { path: '/other', element: <p>other page</p> }],
      { initialEntries: ['/fields'] },
    )
    render(<QueryClientProvider client={createQueryClient()}><I18nProvider><RouterProvider router={router} /></I18nProvider></QueryClientProvider>)
    fireEvent.click(await screen.findByLabelText('Show Watchers'))
    await act(() => router.navigate('/other'))
    expect(router.state.location.pathname).toBe('/fields')
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing', hidden: true }))
    expect((screen.getByLabelText('Show Watchers') as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes', hidden: true }))
    await act(() => router.navigate('/other'))
    expect(router.state.location.pathname).toBe('/other')
  })
})
