// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ me: vi.fn(), getSpace: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { NewDocDialog } from './NewDocDialog'
import { renderWithProviders } from '../../test/renderWithProviders'

const WEB = '11111111-1111-4111-8111-111111111111'
const MOB = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u1', displayName: 'Alice', email: 'a@x' })
  api.getSpace.mockResolvedValue({
    projects: [{ id: WEB, name: 'Website', teamIds: [], participating: true }, { id: MOB, name: 'Mobile', teamIds: [], participating: true }],
    teams: [],
  })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

function open(place?: { projectId: string | null; underParent: boolean }) {
  const onCreate = vi.fn(async () => undefined)
  renderWithProviders(<NewDocDialog open workspaceId="w1" defaultTitle="Notes" place={place} onCreate={onCreate} onClose={() => undefined} />)
  return onCreate
}
const placeBox = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Place' })

describe('a new Doc: who can open it and where it is are two choices (area 3 item 2)', () => {
  it('opened without a place, sharing with a Project proposes that Project as the place, said and changeable', async () => {
    const onCreate = open()
    await screen.findByRole('option', { name: 'Website' })
    expect(placeBox().value).toBe('')
    fireEvent.click(screen.getByRole('radio', { name: 'A Project' }))
    await waitFor(() => expect(placeBox().value).not.toBe(''))
    const proposed = placeBox().value
    expect(screen.getByText(/proposed as the place/)).toBeTruthy()
    // Back to the whole Workspace: the proposal goes with it.
    fireEvent.click(screen.getByRole('radio', { name: /workspace/i }))
    expect(placeBox().value).toBe('')
    fireEvent.click(screen.getByRole('radio', { name: 'A Project' }))
    expect(placeBox().value).toBe(proposed)
    fireEvent.click(screen.getByRole('button', { name: /create/i }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('Notes', expect.objectContaining({ visibility: 'PROJECT', projectId: proposed }), proposed, expect.any(String)))
  })

  it('a place chosen by hand is kept, whatever the sharing', async () => {
    const onCreate = open()
    await screen.findByRole('option', { name: 'Mobile' })
    fireEvent.change(placeBox(), { target: { value: MOB } })
    fireEvent.click(screen.getByRole('radio', { name: 'A Project' }))
    expect(placeBox().value).toBe(MOB)
    fireEvent.click(screen.getByRole('radio', { name: /workspace/i }))
    expect(placeBox().value).toBe(MOB)
    fireEvent.click(screen.getByRole('button', { name: /create/i }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('Notes', expect.objectContaining({ visibility: 'WORKSPACE' }), MOB, expect.any(String)))
  })

  it('made in a Project or under a page, the place is shown, not asked, and sharing does not move it', async () => {
    const onCreate = open({ projectId: WEB, underParent: false })
    expect(await screen.findByText(/Website/)).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Place' })).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: /workspace/i }))
    fireEvent.click(screen.getByRole('button', { name: /create/i }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('Notes', expect.objectContaining({ visibility: 'WORKSPACE' }), WEB, expect.any(String)))
    cleanup()
    open({ projectId: null, underParent: true })
    expect(await screen.findByText(/Under the chosen page/)).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Place' })).toBeNull()
  })
})
