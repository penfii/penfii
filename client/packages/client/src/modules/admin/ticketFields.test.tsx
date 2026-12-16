import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ getTicketFieldSettings: vi.fn(), putTicketFieldSettings: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TicketFieldsSection } from './TicketFieldsSection'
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
