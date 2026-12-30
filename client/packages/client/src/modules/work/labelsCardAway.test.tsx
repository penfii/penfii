import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

// UI-3 L-1 (api's review): the label groups, and a rename being typed, stay when a later read gets no answer.
const api = vi.hoisted(() => ({ getProjectLabels: vi.fn(), listLabelGroups: vi.fn(), createLabelGroup: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { queries } from '../../data/queries'
import { renderWithProviders } from '../../test/renderWithProviders'
import { LabelsCard } from './LabelsCard'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('the labels card while the server is away', () => {
  it('keeps the groups and the name being typed', async () => {
    localStorage.setItem('penfii.locale', 'en-US')
    api.getProjectLabels.mockResolvedValue([])
    api.listLabelGroups.mockResolvedValue([{ id: 'g', projectId: 'p', name: 'Area', selection: 'MULTIPLE', position: 0, version: 1 }])
    const { client } = renderWithProviders(<LabelsCard workspaceId="w" projectId="p" canEdit />, { route: '/' })
    const group = await screen.findByRole('group', { name: 'Area' })
    fireEvent.click(within(group).getByRole('button', { name: /Area/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Rename/ }))
    const field = within(group).getByRole('textbox')
    fireEvent.change(field, { target: { value: 'Region' } })
    const away = new ApiError(502, 'error', 'HTTP 502')
    api.getProjectLabels.mockRejectedValue(away)
    api.listLabelGroups.mockRejectedValue(away)
    await act(async () => { await client.refetchQueries({ queryKey: queries.labelGroups('p').queryKey }) })
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    // Still in the document: a node that was taken away keeps its children and its value.
    expect(field.isConnected).toBe(true)
    expect((field as HTMLInputElement).value).toBe('Region')
  })

  it('keeps the name of a new group until it is made, and sends it again with the same key after a lost answer', async () => {
    localStorage.setItem('penfii.locale', 'en-US')
    api.getProjectLabels.mockResolvedValue([])
    api.listLabelGroups.mockResolvedValue([])
    api.createLabelGroup.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({})
    renderWithProviders(<LabelsCard workspaceId="w" projectId="p" canEdit />, { route: '/' })
    const add = await screen.findByRole<HTMLButtonElement>('button', { name: /^\+/ })
    const name = add.form!.querySelector('input')!
    fireEvent.change(name, { target: { value: 'Area' } })
    fireEvent.click(add)
    expect(await screen.findByText(/we do not know whether it was done/)).toBeTruthy()
    expect(name.value).toBe('Area')
    fireEvent.click(add)
    await waitFor(() => expect(name.value).toBe(''))
    const [first, second] = api.createLabelGroup.mock.calls
    expect(second).toEqual(first)
    expect(typeof first![2]).toBe('string')
  })
})
