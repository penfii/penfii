import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { WorkTicket } from './viewModel'

const api = vi.hoisted(() => ({ bulkTickets: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { BulkBar } from './BulkBar'
import { renderWithProviders } from '../../test/renderWithProviders'

const selected = [{ id: 't1', projectId: 'p' }] as WorkTicket[]

function mount(onResult: (result: unknown) => void) {
  return renderWithProviders(<BulkBar workspaceId="w" selected={selected} result={null} names={new Map()} onClear={() => undefined} onResult={onResult} canArchive={() => true} scope="" onRefresh={() => undefined} />)
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.bulkTickets.mockReset()
})
afterEach(cleanup)

/** The value is chosen by the person: "No priority" is a change to every selected Ticket, not a starting point. */
function choose(label: string) {
  const value = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Value' })
  fireEvent.change(value, { target: { value: [...value.options].find((option) => option.text === label)!.value } })
}

describe('Bulk bar', () => {
  it('opens on "Choose…" and keeps Apply off until a value is chosen, also for "No priority", "No assignee" and "Backlog"', () => {
    mount(() => undefined)
    const apply = screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement
    expect(apply.disabled).toBe(true)
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Value' }).selectedOptions[0]!.text).toBe('Choose…')
    choose('No priority')
    expect(apply.disabled).toBe(false)
    // Another field starts over: its value is not the one chosen for the last field.
    fireEvent.change(screen.getByRole('combobox', { name: 'Change' }), { target: { value: 'ASSIGNEE' } })
    expect(apply.disabled).toBe(true)
    expect(api.bulkTickets).not.toHaveBeenCalled()
  })

  it('locks Apply while the change is sent and hands the result to the page', async () => {
    let finish: (value: unknown) => void = () => undefined
    api.bulkTickets.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const onResult = vi.fn()
    mount(onResult)
    const apply = screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement
    choose('No priority')
    fireEvent.click(apply)
    expect(onResult).toHaveBeenCalledWith(null)
    await waitFor(() => expect(apply.disabled).toBe(true))
    expect(api.bulkTickets).toHaveBeenCalledWith('w', ['t1'], { type: 'PRIORITY', priority: null }, expect.any(String))
    const outcome = { total: 1, succeeded: 1, failed: 0, items: [] }
    finish(outcome)
    await waitFor(() => expect(onResult).toHaveBeenLastCalledWith(outcome))
    expect(apply.disabled).toBe(false)
  })

  it('does not say it failed when no answer came', async () => {
    api.bulkTickets.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    mount(() => undefined)
    choose('No priority')
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(await screen.findByText(/we do not know whether it was done/)).toBeTruthy()
  })

  it('says so when the request fails, and clears that on the next try', async () => {
    api.bulkTickets.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'x'))
    mount(() => undefined)
    choose('No priority')
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(await screen.findByText('Could not send the bulk change. Try again.')).toBeTruthy()
    api.bulkTickets.mockReturnValue(new Promise(() => undefined))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.queryByText('Could not send the bulk change. Try again.')).toBeNull())
  })
})
