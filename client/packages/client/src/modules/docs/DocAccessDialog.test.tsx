import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { DocPage, DocParticipant } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getDoc: vi.fn(), getDocParticipants: vi.fn(), setDocAccess: vi.fn(), searchDirectory: vi.fn(), getSpace: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { DocAccessDialog } from './DocAccessDialog'
import { createQueryClient } from '../../data/queryClient'
import { I18nProvider } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { renderWithProviders } from '../../test/renderWithProviders'

const doc = (over: Partial<DocPage> = {}) => ({
  id: 'p1', workspaceId: 'w', projectId: null, title: '회의록', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null,
  rights: { edit: true, manage: true }, ...over,
}) as DocPage
const person = (userId: string, name: string, role: DocParticipant['role']): DocParticipant => ({ userId, name, role })
const owner = person('u1', 'Alice', 'MANAGER')
const x = person('u2', '박민호', 'VIEWER')
const share = { visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null }
const role = (name: string) => screen.getByLabelText(`${name}: 역할`) as HTMLSelectElement
const saveButton = () => screen.getByRole('button', { name: '저장' }) as HTMLButtonElement
const notice = '다른 사람이 공유 설정을 바꿨습니다. 최신 내용을 불러왔습니다. 변경을 다시 해 주세요.'

function mount(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const onClose = vi.fn()
  const view = (open: boolean) => <DocAccessDialog open={open} page={doc()} workspaceId="w" onClose={onClose} />
  const rendered = renderWithProviders(view(true), { client })
  return { ...rendered, onClose }
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'ko-KR')
  for (const fn of Object.values(api)) fn.mockReset()
  api.getDoc.mockResolvedValue(doc())
  api.getDocParticipants.mockResolvedValue([owner, x])
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.setDocAccess.mockResolvedValue(undefined)
})
afterEach(cleanup)

describe('The sharing dialog of a page (PFI-256)', () => {
  it('saves in one request that names what was read', async () => {
    const { onClose } = mount()
    await screen.findByLabelText('Alice: 역할')
    fireEvent.click(screen.getByRole('radio', { name: '초대한 사람만 (비공개)' }))
    fireEvent.change(role('박민호'), { target: { value: 'EDITOR' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(api.setDocAccess.mock.calls).toEqual([[
      'p1',
      { ...share, visibility: 'RESTRICTED', participants: [{ userId: 'u1', role: 'MANAGER' }, { userId: 'u2', role: 'EDITOR' }] },
      { ...share, participants: [{ userId: 'u1', role: 'MANAGER' }, { userId: 'u2', role: 'VIEWER' }] },
    ]])
  })

  it('draws the button that removes a person as the app’s icon button, not the browser’s own (UI-2-A-8)', async () => {
    mount()
    await screen.findByLabelText('Alice: 역할')
    expect(screen.getByRole('button', { name: /Alice$/ }).classList.contains('icon-button')).toBe(true)
  })

  it('asks for nothing when nothing was changed', async () => {
    const { onClose } = mount()
    await screen.findByLabelText('Alice: 역할')
    fireEvent.click(saveButton())
    expect(onClose).toHaveBeenCalled()
    expect(api.setDocAccess).not.toHaveBeenCalled()
  })

  it('does not save from a cached list while the list is being read again', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    client.setQueryData(queryKeys.doc('p1'), doc())
    client.setQueryData(queryKeys.docParticipants('p1'), [owner, x])
    let answer: (list: DocParticipant[]) => void = () => undefined
    api.getDocParticipants.mockReturnValue(new Promise<DocParticipant[]>((resolve) => { answer = resolve }))
    mount(client)
    expect(saveButton().disabled).toBe(true)
    expect(screen.queryByLabelText('박민호: 역할')).toBeNull()
    await act(async () => { answer([owner]) })
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    expect(screen.queryByLabelText('박민호: 역할')).toBeNull()
    expect(screen.queryByText(notice)).toBeNull()
  })

  it('shows the latest list and says so after a conflict, without sending again', async () => {
    api.setDocAccess.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'changed'))
    const { onClose } = mount()
    await screen.findByLabelText('박민호: 역할')
    fireEvent.change(role('박민호'), { target: { value: 'EDITOR' } })
    api.getDocParticipants.mockResolvedValue([owner])
    fireEvent.click(saveButton())
    expect(await screen.findByText(notice)).toBeTruthy()
    expect(screen.queryByLabelText('박민호: 역할')).toBeNull()
    expect(api.setDocAccess).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    // The next change is made against what is shown now.
    fireEvent.change(role('Alice'), { target: { value: 'EDITOR' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(api.setDocAccess).toHaveBeenCalledTimes(2))
    expect(api.setDocAccess.mock.calls[1]?.[2]).toEqual({ ...share, participants: [{ userId: 'u1', role: 'MANAGER' }] })
  })

  it('takes over a change made while it is open, and only a real one', async () => {
    const { client } = mount()
    await screen.findByLabelText('박민호: 역할')
    fireEvent.change(role('박민호'), { target: { value: 'EDITOR' } })
    // The same people in another order are no change: what is being edited stays.
    api.getDocParticipants.mockResolvedValue([x, owner])
    await act(() => client.invalidateQueries({ queryKey: queryKeys.docParticipants('p1') }))
    expect(screen.queryByText(notice)).toBeNull()
    expect(role('박민호').value).toBe('EDITOR')
    api.getDocParticipants.mockResolvedValue([owner])
    await act(() => client.invalidateQueries({ queryKey: queryKeys.docParticipants('p1') }))
    expect(await screen.findByText(notice)).toBeTruthy()
    expect(screen.queryByLabelText('박민호: 역할')).toBeNull()
  })

  it('shows nobody of a list it is no longer allowed to read, and saves nothing', async () => {
    const { client } = mount(createQueryClient())
    await screen.findByLabelText('박민호: 역할')
    api.getDocParticipants.mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.docParticipants('p1') }))
    expect(await screen.findByText('공유 설정을 불러오지 못했습니다')).toBeTruthy()
    expect(screen.queryByText('박민호')).toBeNull()
    expect(screen.queryByText('Alice')).toBeNull()
    expect(saveButton().disabled).toBe(true)
    client.clear()
  })

  it('drops what was being edited when it is closed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (open: boolean) => <DocAccessDialog open={open} page={doc()} workspaceId="w" onClose={() => undefined} />
    const rendered = renderWithProviders(view(true), { client })
    await screen.findByLabelText('박민호: 역할')
    fireEvent.change(role('박민호'), { target: { value: 'MANAGER' } })
    const again = (open: boolean) => rendered.rerender(<QueryClientProvider client={client}><I18nProvider>{view(open)}</I18nProvider></QueryClientProvider>)
    again(false)
    again(true)
    await waitFor(() => expect(role('박민호').value).toBe('VIEWER'))
  })
})
