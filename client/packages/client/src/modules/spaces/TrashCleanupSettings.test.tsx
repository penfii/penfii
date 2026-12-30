import type { QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ getTrashSettings: vi.fn(), setTrashSettings: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TrashCleanupSettings, parseDays } from './TrashCleanupSettings'
import { renderWithProviders } from '../../test/renderWithProviders'

const settings = (over: object = {}) => ({
  spaceCleanupEnabled: false, spaceCleanupDays: 30, version: 0, updatedAt: null, updatedBy: null, canManage: true, ticketRetentionDays: 0,
  lastRunAt: null, lastRunPurged: null, lastRunHeld: null, lastRunFailed: null, ...over,
})
const mount = (client?: QueryClient) => renderWithProviders(<TrashCleanupSettings workspaceId="w" />, { client })
const toggle = () => screen.getByRole('checkbox', { name: 'Clean up Projects and channels automatically' }) as HTMLInputElement
const days = () => screen.getByRole('textbox', { name: /Keep for/ }) as HTMLInputElement
const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getTrashSettings.mockResolvedValue(settings())
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('The period of the automatic clean-up', () => {
  it('is a whole number of days from 1 to 3650', () => {
    expect(['1', '30', ' 3650 ', '0', '3651', '-1', '1.5', '', 'ten'].map(parseDays)).toEqual([1, 30, 3650, null, null, null, null, null, null])
  })
})

describe('The automatic clean-up setting (PFI-195)', () => {
  it('is off by default with 30 days ready, and says what it does not touch', async () => {
    mount()
    await screen.findByText('Automatic trash clean-up')
    expect(toggle().checked).toBe(false)
    expect(days().value).toBe('30')
    expect(save().disabled).toBe(true)
    expect(screen.getByText('Docs are not deleted automatically.')).toBeTruthy()
    expect(screen.getByText('Tickets are not deleted automatically.')).toBeTruthy()
    expect(screen.getByText(/Messages and attachments go only when/)).toBeTruthy()
  })

  it('shows the server retention of Tickets as read-only text, without an environment name', async () => {
    api.getTrashSettings.mockResolvedValue(settings({ ticketRetentionDays: 90 }))
    mount()
    expect(await screen.findByText(/Tickets are deleted after 90 days in the trash/)).toBeTruthy()
    expect(document.body.textContent).not.toContain('PENFII_')
  })

  it('is read-only for people who are not owners or admins', async () => {
    api.getTrashSettings.mockResolvedValue(settings({ canManage: false, spaceCleanupEnabled: true, spaceCleanupDays: 14 }))
    mount()
    await screen.findByText('Only a Workspace owner or admin can change this.')
    expect(toggle().disabled).toBe(true)
    expect(days().disabled).toBe(true)
    expect(days().value).toBe('14')
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('saves with the version it read, then shows the saved values', async () => {
    api.setTrashSettings.mockResolvedValue(settings({ spaceCleanupEnabled: true, spaceCleanupDays: 45, version: 1 }))
    mount()
    await screen.findByText('Automatic trash clean-up')
    fireEvent.click(toggle())
    fireEvent.change(days(), { target: { value: '45' } })
    fireEvent.click(save())
    await waitFor(() => expect(api.setTrashSettings).toHaveBeenCalledTimes(1))
    expect(api.setTrashSettings).toHaveBeenCalledWith('w', { spaceCleanupEnabled: true, spaceCleanupDays: 45, expectedVersion: 0, confirmEligible: false })
    await waitFor(() => expect(save().disabled).toBe(true))
    expect(toggle().checked).toBe(true)
  })

  it('does not save a period that is not a number of days', async () => {
    mount()
    await screen.findByText('Automatic trash clean-up')
    fireEvent.click(toggle())
    fireEvent.change(days(), { target: { value: '0' } })
    expect(screen.getByText('Enter a whole number from 1 to 3650.')).toBeTruthy()
    expect(save().disabled).toBe(true)
  })

  it('asks before items that are already due are deleted, with the counts, and sends the confirmation on a second step', async () => {
    api.setTrashSettings
      .mockRejectedValueOnce(new ApiError(409, 'cleanup_would_delete', 'x', { projects: 2, channels: 1 }))
      .mockResolvedValueOnce(settings({ spaceCleanupEnabled: true, version: 1 }))
    // The text of the question is in the page before the box is open (it opens in an effect): held back here on purpose.
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) { setTimeout(() => this.setAttribute('open', ''), 20) })
    mount()
    await screen.findByText('Automatic trash clean-up')
    fireEvent.click(toggle())
    fireEvent.click(save())
    expect(await screen.findByText(/2 Project\(s\) and 1 channel\(s\) past the period are deleted permanently at the next clean-up/)).toBeTruthy()
    expect(api.setTrashSettings).toHaveBeenCalledTimes(1)
    fireEvent.click(await screen.findByRole('button', { name: 'Save and delete at the next clean-up' }))
    await waitFor(() => expect(api.setTrashSettings).toHaveBeenCalledTimes(2))
    expect(api.setTrashSettings.mock.calls[1]?.[1]).toMatchObject({ spaceCleanupEnabled: true, confirmEligible: true, expectedVersion: 0 })
  })

  it('keeps what was typed when someone else saved first, and lays it on the latest values when asked', async () => {
    api.setTrashSettings.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'x')).mockRejectedValueOnce(new ApiError(500, 'internal', 'x'))
    mount()
    await screen.findByText('Automatic trash clean-up')
    fireEvent.click(toggle())
    api.getTrashSettings.mockResolvedValue(settings({ spaceCleanupDays: 10, version: 3 }))
    fireEvent.click(save())
    expect(await screen.findByText(/Someone else saved first/)).toBeTruthy()
    await waitFor(() => expect(api.getTrashSettings).toHaveBeenCalledTimes(2))
    expect(toggle().checked).toBe(true)
    expect(days().value).toBe('30')
    fireEvent.click(screen.getByRole('button', { name: 'Apply my changes to the latest' }))
    await waitFor(() => expect(days().value).toBe('10'))
    expect(toggle().checked).toBe(true)
    fireEvent.click(save())
    expect(await screen.findByText(/we do not know whether it was saved\. What you entered is still here/)).toBeTruthy()
    expect(api.setTrashSettings.mock.calls[1]?.[1]).toMatchObject({ spaceCleanupEnabled: true, spaceCleanupDays: 10, expectedVersion: 3 })
  })

  it('keeps what is being typed when someone else saves, and sends the version it started from', async () => {
    api.setTrashSettings.mockRejectedValue(new ApiError(409, 'version_conflict', 'x'))
    const { client } = mount()
    await screen.findByText('Automatic trash clean-up')
    fireEvent.change(days(), { target: { value: '45' } })
    api.getTrashSettings.mockResolvedValue(settings({ spaceCleanupDays: 10, version: 3 }))
    await act(() => client.invalidateQueries())
    expect(await screen.findByText('This was changed elsewhere.')).toBeTruthy()
    expect(days().value).toBe('45')
    fireEvent.click(save())
    await waitFor(() => expect(api.setTrashSettings).toHaveBeenCalledTimes(1))
    expect(api.setTrashSettings.mock.calls[0]?.[1]).toMatchObject({ expectedVersion: 0 })
  })

  it('reports the last run and a failure', async () => {
    api.getTrashSettings.mockResolvedValue(settings({ spaceCleanupEnabled: true, lastRunAt: '2026-12-17T03:00:00Z', lastRunPurged: 2, lastRunHeld: 1, lastRunFailed: 1 }))
    mount()
    expect(await screen.findByText(/deleted 2 · held 1 · failed 1/)).toBeTruthy()
    expect(screen.getByText('Some items could not be cleaned up. See the audit log.')).toBeTruthy()
  })
})
