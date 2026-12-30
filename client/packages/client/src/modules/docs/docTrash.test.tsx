import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { DocPage, DocTrash } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getDoc: vi.fn(), getDocComments: vi.fn(), getDocVersions: vi.fn(), getDocVersion: vi.fn(), getDocParticipants: vi.fn(), resolveReferences: vi.fn(),
  getDocReferences: vi.fn(), getDocTree: vi.fn(), recordDocView: vi.fn(), getSpace: vi.fn(), me: vi.fn(), serverInfo: vi.fn(), listPeople: vi.fn(),
  restoreDoc: vi.fn(), getDocRestorePlaces: vi.fn(), getDocPurgePreview: vi.fn(), purgeDoc: vi.fn(), reauthPassword: vi.fn(), getDocTemplates: vi.fn(),
  referenceCandidates: vi.fn(), convertMarkdown: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocPageView } from './DocPageView'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'

const trash = (over: Partial<DocTrash> = {}): DocTrash => ({
  trashedAt: '2026-10-23T00:00:00Z', trashedBy: { id: 'u2', name: '박민호' }, canRestore: true, canPurge: true, restoreBlocked: null, restorePages: 1,
  restoreTo: { parentId: null, title: null }, needsPlace: false, purgeAt: null, ...over,
})
const trashed = (over: Partial<DocPage> = {}, t: Partial<DocTrash> = {}): DocPage => ({
  id: 'p1', workspaceId: 'w', projectId: null, parentId: null, title: '회의록', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, position: 1,
  contentMd: '본문', revisionNo: 3, latestVersionNo: 2, hasUnversionedChanges: false, materializedAt: '', updatedAt: '', updatedBy: null, createdBy: 'u1',
  liveEditing: false, myRole: 'MANAGER', rights: { edit: false, manage: true }, trash: trash(t), ...over,
})
const refusal = (status: number, code: string) => new ApiError(status, code, code)

function mount() {
  return renderWithProviders(<><DocPageView workspaceId="w" docId="p1" /><NoticeHost /></>, { route: '/w/w/docs?doc=p1', path: '/w/:workspaceId/docs' })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'ko-KR')
  for (const fn of Object.values(api)) fn.mockReset()
  api.getDoc.mockResolvedValue(trashed())
  api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
  api.getDocParticipants.mockResolvedValue([])
  api.getDocTemplates.mockResolvedValue([])
  api.resolveReferences.mockResolvedValue([])
  api.getDocReferences.mockResolvedValue({ items: [], nextCursor: null, count: 0 })
  api.getDocTree.mockResolvedValue([])
  api.recordDocView.mockResolvedValue(undefined)
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.listPeople.mockResolvedValue([])
  api.referenceCandidates.mockResolvedValue({ tickets: [], docs: [] })
})
afterEach(() => { act(() => dismissNotice()); cleanup() })

const banner = () => screen.findByText('휴지통에 있는 문서입니다. 읽기만 할 수 있습니다.')

describe('a page in the trash', () => {
  it('is read-only, says who moved it and that nothing is removed on its own, and offers restore and erase to a manager', async () => {
    mount()
    const box = (await banner()).closest('[role="status"]') as HTMLElement
    expect(within(box).getByText(/박민호/)).toBeTruthy()
    expect(within(box).getByText('자동 삭제 없음 · 복원하거나 영구 삭제할 때까지')).toBeTruthy()
    expect(within(box).getByText('복원 위치: 프로젝트 없음 (최상위)')).toBeTruthy()
    expect(within(box).getByRole('button', { name: '복원' })).toBeTruthy()
    expect(within(box).getByRole('button', { name: '영구 삭제…' })).toBeTruthy()
    // Nothing that writes: no edit, no share, no more-menu, no comments; the history is still there to read.
    expect(screen.queryByRole('button', { name: '편집' })).toBeNull()
    expect(screen.queryByRole('button', { name: /공유|접근/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '더보기' })).toBeNull()
    expect(screen.getByRole('button', { name: '기록' })).toBeTruthy()
    expect(await screen.findByText('본문')).toBeTruthy()
  })

  it('gives a reader the reason instead of buttons, and a manager of an archived Project the reason it cannot come back', async () => {
    api.getDoc.mockResolvedValue(trashed({ rights: { edit: false, manage: false }, myRole: 'VIEWER' }, { canRestore: false, canPurge: false, restoreTo: null }))
    const { unmount } = mount()
    const box = (await banner()).closest('[role="status"]') as HTMLElement
    expect(within(box).getByText('복원은 문서 관리자만 할 수 있습니다.')).toBeTruthy()
    expect(within(box).queryByRole('button')).toBeNull()
    unmount()
    api.getDoc.mockResolvedValue(trashed({}, { canRestore: false, restoreBlocked: 'project_archived', restoreTo: null }))
    mount()
    const closed = (await banner()).closest('[role="status"]') as HTMLElement
    expect(within(closed).getByText('프로젝트가 보관되어 있어 복원하거나 영구 삭제할 수 없습니다.')).toBeTruthy()
    expect(within(closed).queryByRole('button', { name: '복원' })).toBeNull()
    expect(within(closed).getByRole('button', { name: '영구 삭제…' })).toBeTruthy()
  })

  it('says that the Project is in the trash when that is why the page cannot come back', async () => {
    api.getDoc.mockResolvedValue(trashed({}, { canRestore: false, canPurge: false, restoreBlocked: 'project_trashed', restoreTo: null }))
    mount()
    const box = (await banner()).closest('[role="status"]') as HTMLElement
    expect(within(box).getByText('프로젝트가 휴지통에 있어 복원하거나 영구 삭제할 수 없습니다.')).toBeTruthy()
    expect(within(box).queryByText('복원은 문서 관리자만 할 수 있습니다.')).toBeNull()
  })
})

// UI-3-S-2: trashed while somebody was writing: their text is kept, and the page says so.
describe('a trashed page with unsaved changes in this browser', () => {
  afterEach(() => localStorage.removeItem('penfii.doc.editDraft.v2:u1:p1'))

  it.each([[true], [false]])('says they are kept (there are some: %s)', async (kept) => {
    if (kept) {
      localStorage.setItem('penfii.doc.editDraft.v2:u1:p1', JSON.stringify({
        v: 2, markdown: '본문 그리고 더', title: '회의록', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt: Date.now(), baseMarkdown: '본문',
      }))
    }
    mount()
    await banner()
    await screen.findByText('본문')
    if (kept) expect(await screen.findByText(/저장하지 않은 변경은 이 브라우저에 남아 있습니다/)).toBeTruthy()
    else expect(screen.queryByText(/저장하지 않은 변경은/)).toBeNull()
  })
})

describe('the top level of a Project (UI-1-R-3)', () => {
  const inProject = () => trashed({ projectId: 'pr' })
  beforeEach(() => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'pr', name: 'Alpha' }], channels: [], dms: [] })
    api.getDoc.mockResolvedValue(inProject())
  })

  it('names the Project the page goes back into, on the banner and in the list of places', async () => {
    api.restoreDoc.mockRejectedValueOnce(refusal(409, 'restore_place_required'))
    api.getDocRestorePlaces.mockResolvedValue({ top: true, items: [], truncated: false })
    mount()
    await banner()
    expect(await screen.findByText('복원 위치: Alpha (최상위)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '복원' }))
    const dialog = await screen.findByRole('dialog', { name: '복원할 위치를 선택해 주세요' })
    expect(await within(dialog).findByRole('radio', { name: 'Alpha (최상위)' })).toBeTruthy()
  })

  it('keeps the top level on offer, without a name, when the Project is not among those the person is given', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
    api.restoreDoc.mockRejectedValueOnce(refusal(409, 'restore_place_required'))
    api.getDocRestorePlaces.mockResolvedValue({ top: true, items: [], truncated: false })
    mount()
    await banner()
    expect(await screen.findByText('복원 위치: 최상위')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '복원' }))
    const dialog = await screen.findByRole('dialog', { name: '복원할 위치를 선택해 주세요' })
    expect(await within(dialog).findByRole('radio', { name: '최상위' })).toBeTruthy()
  })
})

describe('restoring', () => {
  it('goes back to the original place at once and says so', async () => {
    api.restoreDoc.mockResolvedValue({ id: 'p1', restored: ['p1'], parentId: null, pages: 1, doc: trashed({ trash: undefined, rights: { edit: true, manage: true } }) })
    mount()
    await banner()
    fireEvent.click(screen.getByRole('button', { name: '복원' }))
    await waitFor(() => expect(api.restoreDoc).toHaveBeenCalledWith('p1', undefined))
    expect(await screen.findByText('문서를 복원했습니다')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('asks for a place when the original is not usable, offers only the places the server gave, and sends nothing until one is chosen', async () => {
    api.restoreDoc.mockRejectedValueOnce(refusal(409, 'restore_place_required')).mockResolvedValueOnce({ id: 'p1', restored: ['p1'], parentId: 'x', pages: 1, doc: trashed({ trash: undefined }) })
    api.getDocRestorePlaces.mockResolvedValue({ top: true, items: [{ id: 'x', title: '기획', parentId: null }], truncated: false })
    mount()
    await banner()
    fireEvent.click(screen.getByRole('button', { name: '복원' }))
    const dialog = await screen.findByRole('dialog', { name: '복원할 위치를 선택해 주세요' })
    expect(within(dialog).getByText('원래 위치를 사용할 수 없습니다. 권한이 있는 위치만 보여 드립니다.')).toBeTruthy()
    expect(await within(dialog).findByRole('radio', { name: '프로젝트 없음 (최상위)' })).toBeTruthy()
    const confirm = within(dialog).getByRole('button', { name: '복원' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(within(dialog).queryByRole('searchbox')).toBeNull()
    fireEvent.click(within(dialog).getByRole('radio', { name: '기획' }))
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    await waitFor(() => expect(api.restoreDoc).toHaveBeenLastCalledWith('p1', { parentId: 'x' }))
    expect(await screen.findByText('문서를 복원했습니다')).toBeTruthy()
  })

  it('shows a search box above a long list, and the top of the tree is chosen as null', async () => {
    api.restoreDoc.mockRejectedValueOnce(refusal(409, 'restore_place_required')).mockResolvedValueOnce({ id: 'p1', restored: ['p1'], parentId: null, pages: 1, doc: trashed({ trash: undefined }) })
    api.getDocRestorePlaces.mockResolvedValue({
      top: true,
      items: Array.from({ length: 13 }, (_, n) => ({ id: `d${n}`, title: `문서 ${n}`, parentId: null })),
      truncated: true,
    })
    mount()
    await banner()
    fireEvent.click(screen.getByRole('button', { name: '복원' }))
    const dialog = await screen.findByRole('dialog', { name: '복원할 위치를 선택해 주세요' })
    expect(await within(dialog).findByRole('searchbox', { name: '위치 검색' })).toBeTruthy()
    expect(within(dialog).getByText('위치가 더 있습니다. 검색으로 좁혀 보세요.')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('radio', { name: '프로젝트 없음 (최상위)' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '복원' }))
    await waitFor(() => expect(api.restoreDoc).toHaveBeenLastCalledWith('p1', { parentId: null }))
  })

  it('says there is no place, as an alert with the focus on Close, when the person has none', async () => {
    api.restoreDoc.mockRejectedValue(refusal(409, 'no_restore_place'))
    mount()
    await banner()
    fireEvent.click(screen.getByRole('button', { name: '복원' }))
    const dialog = await screen.findByRole('dialog', { name: '복원할 수 있는 위치가 없습니다' })
    expect(within(dialog).getByRole('alert')).toBeTruthy()
    // The dialog has its own close icon; the one the person is meant to press is the button in its footer.
    await waitFor(() => expect(document.activeElement).toBe(dialog.querySelector('.dialog-actions button')))
    expect((document.activeElement as HTMLElement).textContent).toBe('닫기')
  })

  it.each([
    [409, 'not_trashed', '다른 사람이 이미 복원했습니다.'],
    [404, 'not_found', '이 문서는 영구 삭제되어 찾을 수 없습니다.'],
    [403, 'forbidden', '복원은 문서 관리자만 할 수 있습니다.'],
    [409, 'project_archived', '프로젝트가 보관되어 있어 복원하거나 영구 삭제할 수 없습니다.'],
    [409, 'other', '복원하지 못했습니다. 문서는 휴지통에 그대로 있습니다.'],
    [500, 'internal', '답을 받지 못해 처리되었는지 알 수 없습니다. 지금 상태를 확인한 뒤 필요하면 다시 시도해 주세요.'],
  ])('answers a refusal (%i %s) in words and leaves the page as it was', async (status, code, message) => {
    api.restoreDoc.mockRejectedValue(refusal(status, code))
    mount()
    await banner()
    fireEvent.click(screen.getByRole('button', { name: '복원' }))
    const notice = await screen.findByText(message, { selector: '[role="status"] *, [role="alert"] *, [role="alert"], [role="status"]' }).catch(() => screen.findByText(message))
    expect(notice).toBeTruthy()
    expect(screen.queryByText('문서를 복원했습니다')).toBeNull()
  })
})

describe('erasing for good', () => {
  it('says what goes and what stays, asks for the password when the sign-in is not recent, then erases once', async () => {
    api.getDocPurgePreview.mockResolvedValue({ id: 'p1', title: '회의록', versions: 2, comments: 1, filesErased: 1, filesKept: 1, trashedBelow: 3, hiddenBelow: true })
    api.purgeDoc.mockRejectedValueOnce(new ApiError(403, 'reauth_required', 'reauth', { methods: ['password'] })).mockResolvedValueOnce({ id: 'p1', filesErased: 1, filesKept: 1 })
    api.reauthPassword.mockResolvedValue(undefined)
    mount()
    await banner()
    fireEvent.click(screen.getByRole('button', { name: '영구 삭제…' }))
    const dialog = await screen.findByRole('dialog', { name: '영구 삭제' })
    expect(await within(dialog).findByText('버전 2개')).toBeTruthy()
    expect(within(dialog).getByText('댓글 1개')).toBeTruthy()
    expect(within(dialog).getByText('이 문서에서만 쓰는 파일 1개')).toBeTruthy()
    expect(within(dialog).getByText('다른 곳에서도 쓰는 파일 1개')).toBeTruthy()
    expect(within(dialog).getByText('휴지통의 하위 문서 3개 (따로 복원하거나 삭제)')).toBeTruthy()
    expect(within(dialog).getByText('볼 수 없는 하위 문서가 더 있을 수 있습니다.')).toBeTruthy()
    // The first focus is on Cancel, not on the danger button.
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '취소' }))
    expect(api.purgeDoc).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '영구 삭제' }))
    const password = await screen.findByLabelText('비밀번호')
    expect(api.purgeDoc).toHaveBeenCalledTimes(1)
    fireEvent.change(password, { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: '확인' }))
    await waitFor(() => expect(api.reauthPassword).toHaveBeenCalledWith('secret'))
    await waitFor(() => expect(api.purgeDoc).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('문서를 영구 삭제했습니다')).toBeTruthy()
  })

  it('does nothing when the password step is cancelled, and says that nothing was erased when the call fails', async () => {
    api.getDocPurgePreview.mockResolvedValue({ id: 'p1', title: '회의록', versions: 0, comments: 0, filesErased: 0, filesKept: 0, trashedBelow: 0, hiddenBelow: false })
    api.purgeDoc.mockRejectedValueOnce(new ApiError(403, 'reauth_required', 'reauth', { methods: ['password'] })).mockRejectedValueOnce(refusal(409, 'other'))
    mount()
    await banner()
    fireEvent.click(screen.getByRole('button', { name: '영구 삭제…' }))
    const dialog = await screen.findByRole('dialog', { name: '영구 삭제' })
    await within(dialog).findByText('문서 본문과 편집 기록')
    fireEvent.click(within(dialog).getByRole('button', { name: '영구 삭제' }))
    const reauth = await screen.findByRole('dialog', { name: '본인 확인' })
    fireEvent.click(within(reauth).getByRole('button', { name: '취소' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '본인 확인' })).toBeNull())
    expect(api.purgeDoc).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('문서를 영구 삭제했습니다')).toBeNull()

    fireEvent.click(within(screen.getByRole('dialog', { name: '영구 삭제' })).getByRole('button', { name: '영구 삭제' }))
    expect(await screen.findByText('영구 삭제하지 못했습니다. 지워진 것은 없습니다.')).toBeTruthy()
    expect(screen.getByRole('dialog', { name: '영구 삭제' })).toBeTruthy()
  })
})
