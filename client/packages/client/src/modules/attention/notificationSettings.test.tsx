import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { NotificationPreferences } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getNotificationPreferences: vi.fn(), saveNotificationPreferences: vi.fn(), getMutedChannels: vi.fn() }))
vi.mock('../../api', () => ({ api }))
vi.mock('../push/PushSettings', () => ({ PushSettings: () => null }))

import { NotificationSettings } from './NotificationSettings'
import { renderWithProviders } from '../../test/renderWithProviders'

const prefs = (over: Partial<NotificationPreferences> = {}): NotificationPreferences => ({ level: 'ALL', dnd: { enabled: false, schedule: null, snoozeUntil: null }, external: {}, version: 1, dndActive: false, ...over })
const radio = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLInputElement
const quiet = () => screen.getByRole('checkbox', { name: 'Use Do Not Disturb' }) as HTMLInputElement
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getNotificationPreferences.mockReset().mockResolvedValue(prefs())
  api.getMutedChannels.mockReset().mockResolvedValue({ channelIds: [] })
  api.saveNotificationPreferences.mockReset()
})
afterEach(cleanup)

async function mount() {
  const view = renderWithProviders(<NotificationSettings />)
  await screen.findByRole('button', { name: 'Save notification settings' })
  return view
}

describe('Notification settings keep what was chosen (PFI-252)', () => {
  it('keeps it when the settings change elsewhere, sends the version it started from and applies only what was changed', async () => {
    api.saveNotificationPreferences.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'x'))
    const { client } = await mount()
    fireEvent.click(radio(/Only what is addressed to me/))
    api.getNotificationPreferences.mockResolvedValue(prefs({ version: 2, dnd: { enabled: true, schedule: { days: [5], start: '23:00', end: '06:00', timeZone: 'UTC' }, snoozeUntil: null } }))
    await act(() => client.invalidateQueries())
    expect(await screen.findByText('This was changed elsewhere.')).toBeTruthy()
    expect(radio(/Only what is addressed to me/).checked).toBe(true)
    save()
    await waitFor(() => expect(api.saveNotificationPreferences).toHaveBeenCalledTimes(1))
    expect(api.saveNotificationPreferences.mock.calls[0]![0]).toMatchObject({ expectedVersion: 1, level: 'DIRECT_ONLY' })
    fireEvent.click(await screen.findByRole('button', { name: 'Apply my changes to the latest' }))
    await waitFor(() => expect(quiet().checked).toBe(true))
    expect(radio(/Only what is addressed to me/).checked).toBe(true)
  })

  // The read of the preferences after a save can still be the one from before it.
  it('does not take an older read back over what was just saved', async () => {
    api.saveNotificationPreferences.mockImplementation(async (body: { level: 'ALL' | 'DIRECT_ONLY'; expectedVersion: number }) => prefs({ level: body.level, version: body.expectedVersion + 1 }))
    await mount()
    fireEvent.click(radio(/Only what is addressed to me/))
    save()
    await screen.findByText('Saved')
    await waitFor(() => expect(api.getNotificationPreferences).toHaveBeenCalledTimes(2))
    expect(radio(/Only what is addressed to me/).checked).toBe(true)
    save()
    await waitFor(() => expect(api.saveNotificationPreferences).toHaveBeenCalledTimes(2))
    expect(api.saveNotificationPreferences.mock.calls[1]![0].expectedVersion).toBe(2)
  })
})

describe('quiet hours with the same start and end (PFI-258)', () => {
  const hours = (start: string, end: string) => ({ enabled: true, schedule: { days: [0], start, end, timeZone: 'UTC' }, snoozeUntil: null })

  it('are refused at the field until the times differ or Do Not Disturb is off', async () => {
    api.getNotificationPreferences.mockResolvedValue(prefs({ dnd: hours('09:00', '09:00') }))
    await mount()
    const button = screen.getByRole('button', { name: 'Save notification settings' }) as HTMLButtonElement
    expect(screen.getByRole('alert').textContent).toContain('same start and end time')
    expect(button.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Until'), { target: { value: '10:00' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(button.disabled).toBe(false)
    fireEvent.change(screen.getByLabelText('Until'), { target: { value: '09:00' } })
    fireEvent.click(quiet())
    expect(button.disabled).toBe(false)
  })
})

describe('the muted channels', () => {
  it.each([403, 500])('are not said to be none when their read is answered %i', async (status) => {
    api.getMutedChannels.mockRejectedValue(new ApiError(status, 'x', 'x'))
    await mount()
    expect((await screen.findByRole('alert')).textContent).toContain('Try again')
    expect(screen.queryByText('No muted channels.')).toBeNull()
  })
})
