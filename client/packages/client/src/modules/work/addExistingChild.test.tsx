import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Ticket } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getChildCandidates: vi.fn(), getTicket: vi.fn(), updateTicket: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { AddExistingChild } from './AddExistingChild'

const parent = { id: 'epic', projectId: 'p', key: 'PFI-1', title: 'Release epic', hierarchyKind: 'EPIC' } as unknown as Ticket
const candidate = (over: Record<string, unknown> = {}) => ({ id: 'c1', key: 'PFI-131', title: 'Loose task', hierarchyKind: 'TASK', statusName: 'Todo', statusCategory: 'NOT_STARTED', ...over })

function mount(onAdded = vi.fn(), parentDone = false) {
  renderWithProviders(<AddExistingChild parent={parent} parentDone={parentDone} onAdded={onAdded} />, { route: '/w/w/projects/p', path: '/w/:workspaceId/projects/:projectId' })
  return onAdded
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
})
afterEach(() => cleanup())

describe('Add existing task', () => {
  it('adds a ticket that has no other parent at once, with the revision it read', async () => {
    api.getChildCandidates.mockResolvedValue({ items: [candidate()], hasMore: false })
    api.getTicket.mockResolvedValue({ id: 'c1', revisionNo: 7, parentId: null })
    api.updateTicket.mockResolvedValue({ id: 'c1' })
    const onAdded = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add existing task' }))
    fireEvent.click(await screen.findByRole('button', { name: /PFI-131/ }))
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalled())
    expect(api.updateTicket.mock.calls[0]![0]).toBe('c1')
    expect(api.updateTicket.mock.calls[0]![1]).toEqual({ expectedRevision: 7, parentId: 'epic' })
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith('c1'))
  })

  it('asks before moving a ticket from another parent and says where it comes from', async () => {
    api.getChildCandidates.mockResolvedValue({ items: [candidate({ currentParent: { id: 'other', key: 'PFI-104', title: 'Other epic' } })], hasMore: false })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add existing task' }))
    expect(await screen.findByText('Now under: PFI-104')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /PFI-131/ }))
    // Each ticket is named by its key and its title (PFI-178), so two tickets with similar keys are not confused.
    expect(await screen.findByText('Moves PFI-131 “Loose task” from PFI-104 “Other epic” to PFI-1 “Release epic”.')).toBeTruthy()
    expect(api.updateTicket).not.toHaveBeenCalled()
  })

  it('says the move in Korean with the particles that fit each title, never "을(를)" for a title that ends in a Hangul letter (PFI-178)', async () => {
    localStorage.setItem('penfii.locale', 'ko-KR')
    api.getChildCandidates.mockResolvedValue({ items: [candidate({ key: 'QNWW-008', title: '로그인 오류', currentParent: { id: 'other', key: 'QNWW-007', title: '인증' } })], hasMore: false })
    renderWithProviders(<AddExistingChild parent={{ ...parent, key: 'QNWW-001', title: '결제 개편' } as unknown as Ticket} parentDone={false} onAdded={vi.fn()} />, { route: '/w/w/projects/p', path: '/w/:workspaceId/projects/:projectId' })
    fireEvent.click(await screen.findByRole('button', { name: '기존 작업 추가' }))
    fireEvent.click(await screen.findByRole('button', { name: /QNWW-008/ }))
    expect(await screen.findByText('QNWW-008 “로그인 오류”를 QNWW-007 “인증”에서 QNWW-001 “결제 개편”으로 옮깁니다.')).toBeTruthy()
  })

  it('has its Close button in the popover header, above the list, and it closes the popover', async () => {
    api.getChildCandidates.mockResolvedValue({ items: [candidate()], hasMore: false })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add existing task' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add existing task' })
    const close = within(dialog).getByRole('button', { name: 'Close' })
    const head = close.closest('.add-existing-head')
    expect(head).not.toBeNull()
    // The header comes first: before the search box and the list.
    expect(dialog.firstElementChild).toBe(head)
    fireEvent.click(close)
    expect(screen.queryByRole('dialog', { name: 'Add existing task' })).toBeNull()
  })

  it('asks again when the parent changed meanwhile, and writes nothing', async () => {
    api.getChildCandidates.mockResolvedValue({ items: [candidate({ currentParent: { id: 'other', key: 'PFI-104', title: 'x' } })], hasMore: false })
    api.getTicket.mockResolvedValue({ id: 'c1', revisionNo: 8, parentId: 'third' })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add existing task' }))
    fireEvent.click(await screen.findByRole('button', { name: /PFI-131/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add' }))
    expect(await screen.findByText(/The parent changed in the meantime/)).toBeTruthy()
    expect(api.updateTicket).not.toHaveBeenCalled()
  })

  it('retries once on a revision conflict and then adds', async () => {
    api.getChildCandidates.mockResolvedValue({ items: [candidate()], hasMore: false })
    api.getTicket.mockResolvedValueOnce({ id: 'c1', revisionNo: 7, parentId: null }).mockResolvedValueOnce({ id: 'c1', revisionNo: 8, parentId: null })
    api.updateTicket.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict')).mockResolvedValueOnce({ id: 'c1' })
    const onAdded = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add existing task' }))
    fireEvent.click(await screen.findByRole('button', { name: /PFI-131/ }))
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith('c1'))
    expect(api.updateTicket.mock.calls.map((call) => (call[1] as { expectedRevision: number }).expectedRevision)).toEqual([7, 8])
  })

  it('removes a ticket that can no longer be added and says so', async () => {
    api.getChildCandidates.mockResolvedValue({ items: [candidate()], hasMore: false })
    api.getTicket.mockResolvedValue({ id: 'c1', revisionNo: 7, parentId: null })
    api.updateTicket.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Add existing task' }))
    fireEvent.click(await screen.findByRole('button', { name: /PFI-131/ }))
    expect(await screen.findByText('This ticket can no longer be added as a child.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /PFI-131/ })).toBeNull()
  })

  it('keeps the query and offers a retry when the search fails, and Escape changes nothing', async () => {
    api.getChildCandidates.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ items: [candidate()], hasMore: false })
    mount()
    const opener = screen.getByRole('button', { name: 'Add existing task' })
    fireEvent.click(opener)
    expect(await screen.findByText(/Could not search tickets/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: /PFI-131/ })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('searchbox')).toBeNull())
    expect(api.updateTicket).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(opener)
  })
})
