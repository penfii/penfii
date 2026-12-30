import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ runAutomationRule: vi.fn(), listAutomationRules: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ManualRunDialog } from './ManualRun'
import { renderWithProviders } from '../../test/renderWithProviders'

const rule = { ruleId: 'r1', name: 'Escalate', buttonLabel: 'Escalate now', targetKind: 'TICKET' as const, maxTargets: 1, variables: [{ name: 'note', label: 'Note', valueType: 'TEXT', required: true }] }

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.runAutomationRule.mockReset().mockResolvedValue({ runIds: ['x'] })
  api.listAutomationRules.mockReset().mockResolvedValue({ rules: [] })
})
afterEach(cleanup)

describe('Manual run dialog', () => {
  it('asks only for the declared inputs and sends one run for the ticket with a stable request id', async () => {
    renderWithProviders(<ManualRunDialog rule={rule} projectId="p" ticketId="t1" onClose={() => {}} />)
    const run = screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement
    expect(run.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'urgent' } })
    fireEvent.click(run)
    await waitFor(() => expect(api.runAutomationRule).toHaveBeenCalledTimes(1))
    const [id, body] = api.runAutomationRule.mock.calls[0]!
    expect(id).toBe('r1')
    expect(body).toMatchObject({ ticketIds: ['t1'], projectId: null, inputs: { note: 'urgent' } })
    expect(typeof body.requestId).toBe('string')
    expect(await screen.findByText(/accepted/)).toBeTruthy()
  })

  it('after a lost answer sends the same inputs with the same id, and changed inputs with one of their own', async () => {
    api.runAutomationRule.mockRejectedValue(new TypeError('Failed to fetch'))
    renderWithProviders(<ManualRunDialog rule={rule} projectId="p" ticketId="t1" onClose={() => {}} />)
    const note = screen.getByLabelText('Note')
    const press = async (times: number) => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }))
      await waitFor(() => expect(api.runAutomationRule).toHaveBeenCalledTimes(times))
      await screen.findByText(/we do not know whether it was done/)
    }
    fireEvent.change(note, { target: { value: 'urgent' } })
    await press(1)
    await press(2)
    fireEvent.change(note, { target: { value: 'can wait' } })
    await press(3)
    const [first, second, third] = api.runAutomationRule.mock.calls.map((call) => call[1])
    expect(second).toEqual(first)
    expect(third.inputs).toEqual({ note: 'can wait' })
    expect(third.requestId).not.toBe(first.requestId)
    for (const body of [first, third]) expect(body.requestId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  })

  it('moves the focus to the result when the run is accepted, so it is not left on the removed Run button', async () => {
    renderWithProviders(<ManualRunDialog rule={rule} projectId="p" ticketId="t1" onClose={() => {}} />)
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'urgent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    const result = await screen.findByRole('status')
    await waitFor(() => expect(document.activeElement).toBe(result))
  })

  it('links to the run history only for a person who manages the rule', async () => {
    api.listAutomationRules.mockResolvedValue({ rules: [{ id: 'r1' }] })
    const view = renderWithProviders(<ManualRunDialog rule={{ ...rule, variables: [] }} projectId="p" ticketId="t1" workspaceId="w" onClose={() => {}} />, { route: '/' })
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    const link = await screen.findByRole('link', { name: 'See the run history' })
    expect(link.getAttribute('href')).toBe('/w/w/automation/r1?tab=history')
    expect(api.listAutomationRules).toHaveBeenCalledWith('w', { projectId: 'p' })
    view.unmount()

    api.listAutomationRules.mockResolvedValue({ rules: [] })
    renderWithProviders(<ManualRunDialog rule={{ ...rule, variables: [] }} projectId="p" ticketId="t1" workspaceId="w" onClose={() => {}} />, { route: '/' })
    fireEvent.click(screen.getByRole('button', { name: 'Run' }))
    await screen.findByText(/accepted/)
    await waitFor(() => expect(api.listAutomationRules).toHaveBeenCalledTimes(2))
    // Let the list arrive before asserting the absence, so the check is not passing only because it is still loading.
    await act(async () => { await api.listAutomationRules.mock.results[1]!.value })
    expect(screen.queryByRole('link', { name: 'See the run history' })).toBeNull()
  })
})
