import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { DocPage, DocVersion } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getDoc: vi.fn(), getDocVersions: vi.fn(), getDocVersion: vi.fn(), restoreDocVersion: vi.fn(), createDocVersion: vi.fn(), getDocRecords: vi.fn(),
  getDocComments: vi.fn(), getDocParticipants: vi.fn(), getDocReferences: vi.fn(), getDocTree: vi.fn(), resolveReferences: vi.fn(),
  me: vi.fn(), getSpace: vi.fn(), listPeople: vi.fn(), serverInfo: vi.fn(), recordDocView: vi.fn(), searchDirectory: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { queryKeys } from '../../data/queryKeys'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { claimTab } from '../../app/tabDrafts'
import { DocPageView } from './DocPageView'

const page = (over: Partial<DocPage> = {}): DocPage => ({
  id: 'p1', workspaceId: 'w', projectId: null, parentId: null, title: '절차', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, position: 1,
  contentMd: '지금 저장한 글', revisionNo: 3, latestVersionNo: 2, hasUnversionedChanges: true, materializedAt: '', updatedAt: '2026-10-22T00:00:00Z', updatedBy: 'u2',
  createdBy: 'u1', liveEditing: false, myRole: 'MANAGER', rights: { edit: true, manage: true }, ...over,
})
const version = (no: number, over: Partial<DocVersion> = {}): DocVersion => ({
  versionNo: no, title: '절차', sourceRevisionNo: no, createdBy: 'u1', createdByName: 'Alice', createdAt: '2026-10-20T00:00:00Z', isCurrent: false,
  via: null, contentMd: `버전 ${String(no)}의 글`, ...over,
})

function versions(...items: DocVersion[]) {
  api.getDocVersions.mockResolvedValue({ items, nextBefore: null })
  api.getDocVersion.mockImplementation(async (_doc: string, no: number) => items.find((item) => item.versionNo === no) ?? Promise.reject(new ApiError(404, 'not_found', 'no')))
}
const mount = (search = '') => renderWithProviders(<><DocPageView workspaceId="w" docId="p1" /><NoticeHost /></>, { route: `/w/w/docs${search}`, path: '/w/:workspaceId/docs' })
const button = (name: string | RegExp) => screen.findByRole('button', { name, hidden: true })
const press = async (name: string | RegExp) => { const found = await button(name); await act(async () => { fireEvent.click(found) }) }
const window_ = () => screen.queryByRole('dialog', { name: '버전 기록', hidden: true })
const row = (name: RegExp) => button(name)

beforeEach(async () => {
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'ko-KR')
  sessionStorage.setItem('penfii.tab.id', 'me')
  await claimTab()
  for (const fn of Object.values(api)) fn.mockReset()
  api.getDoc.mockResolvedValue(page())
  api.getDocRecords.mockResolvedValue({ items: [], nextBefore: null, recordedSince: '2026-10-01T00:00:00Z', retentionDays: 90 })
  api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
  api.getDocParticipants.mockResolvedValue([])
  api.getDocReferences.mockResolvedValue({ items: [], nextCursor: null, count: 0 })
  api.getDocTree.mockResolvedValue([])
  api.resolveReferences.mockResolvedValue([])
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.listPeople.mockResolvedValue([{ userId: 'u2', displayName: '박민호', email: 'm@x', role: 'MEMBER', state: 'ACTIVE', jobTitle: null, timeZone: null, statusEmoji: null }])
  api.serverInfo.mockResolvedValue({ limits: {} })
})
afterEach(() => { dismissNotice(); cleanup() })

describe('what a Doc history opens with (PFI-348)', () => {
  it('compares the last Version with the saved page when the page has moved on', async () => {
    versions(version(2, { via: 'Codex', origin: 'beforeRestore' }), version(1))
    mount()
    await press('기록')
    expect(await screen.findByText('지금 저장한 글', { selector: '.hview-text p *, .hview-text p' })).toBeTruthy()
    expect((await row(/현재 저장본/)).textContent).toContain('박민호')
    expect((await row(/^버전 2/)).textContent).toContain('복원 전에 남김')
    expect((await row(/^버전 2/)).textContent).toContain('Codex 앱을 통해')
    // A Version made before the server kept how it came to be says nothing about it.
    expect((await row(/^버전 1/)).textContent).not.toContain('복원 전에')
    expect((screen.getByLabelText('비교 기준') as HTMLSelectElement).value).toBe('2')
    // The saved page has no restore of its own.
    expect(screen.queryByRole('button', { name: '이 버전 복원…', hidden: true })).toBeNull()
  })

  it('puts the last Version first, marked current, and compares it with the one before', async () => {
    versions(version(2, { isCurrent: true, contentMd: '지금 저장한 글' }), version(1))
    mount()
    await press('기록')
    await waitFor(async () => expect((await row(/^버전 2/)).getAttribute('aria-current')).toBe('true'))
    expect(screen.queryByRole('button', { name: /현재 저장본/, hidden: true })).toBeNull()
    expect((screen.getByLabelText('비교 기준') as HTMLSelectElement).value).toBe('1')
  })

  it('shows the whole page and why there is nothing to compare when no Version was made', async () => {
    api.getDoc.mockResolvedValue(page({ latestVersionNo: null }))
    versions()
    mount()
    await press('기록')
    expect(await screen.findByText(/아직 만든 버전이 없습니다\. 저장만으로는/)).toBeTruthy()
    expect(screen.queryByRole('group', { name: '보기', hidden: true })).toBeNull()
  })

  it('says that a number in the address is no Version of this page', async () => {
    versions(version(2), version(1))
    mount('?history=9')
    expect(await screen.findByText('이 버전을 찾을 수 없습니다. 목록에서 다른 버전을 고르세요.')).toBeTruthy()
  })

  it('says that the page can no longer be seen, with no old text and nothing to try again', async () => {
    versions(version(2), version(1))
    const { client } = mount('?history=current')
    expect(await screen.findByText('지금 저장한 글', { selector: '.hview-text p *, .hview-text p' })).toBeTruthy()
    api.getDocVersions.mockRejectedValue(new ApiError(404, 'not_found', 'no'))
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.docVersions('p1') }) })
    expect(await screen.findByText('이제 이 문서를 볼 수 없습니다.')).toBeTruthy()
    expect(document.querySelector('.hview')?.textContent).not.toContain('지금 저장한 글')
    expect(screen.queryByRole('button', { name: '다시 시도', hidden: true })).toBeNull()
  })

  it('keeps what is being read when someone saves, until asked to compare again', async () => {
    versions(version(2), version(1))
    const { client } = mount('?history=current')
    expect(await screen.findByText('지금 저장한 글', { selector: '.hview-text p *, .hview-text p' })).toBeTruthy()
    act(() => { client.setQueryData(queryKeys.doc('p1'), page({ revisionNo: 4, contentMd: '남이 저장한 글' })) })
    expect(await screen.findByText(/새로 저장된 내용이 있습니다/)).toBeTruthy()
    expect(document.querySelector('.hview-text')?.textContent).not.toContain('남이')
    await press('다시 비교')
    expect(document.querySelector('.hview-text')?.textContent).toContain('남이')
  })

  it('follows a heading link inside a Version to that Version\'s own heading', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '## 끝\n' }))
    versions(version(1, { isCurrent: true, contentMd: '[아래로](#끝)\n\n## 끝\n' }))
    mount('?history=1')
    const link = await screen.findByRole('link', { name: '아래로', hidden: true })
    const target = document.getElementById('hview-p1-full-끝')!
    expect(target).not.toBeNull()
    const scroll = vi.fn()
    target.scrollIntoView = scroll
    fireEvent.click(link)
    expect(scroll).toHaveBeenCalled()
  })
})

describe('restoring from the history (PFI-348)', () => {
  const preview = async () => {
    mount('?history=1')
    await press('이 버전 복원…')
    await screen.findByText('버전 1로 복원하면 이렇게 바뀝니다')
  }

  it('shows the change first, restores from the revision shown and closes', async () => {
    versions(version(2), version(1))
    api.restoreDocVersion.mockResolvedValue({ ...page({ revisionNo: 4, contentMd: '버전 1의 글' }), restoredVersionNo: 1, keptVersionNo: 3 })
    await preview()
    expect(screen.getByText('지금 저장본은 버전으로 만든 적이 없어, 먼저 버전 3으로 남긴 뒤 복원합니다.')).toBeTruthy()
    expect(api.restoreDocVersion).not.toHaveBeenCalled()
    await press('버전 1로 복원')
    expect(api.restoreDocVersion).toHaveBeenCalledWith('p1', 1, 3)
    await waitFor(() => expect(window_()).toBeNull())
    expect(await screen.findByText(/버전 1을 복원했습니다/)).toBeTruthy()
  })

  it('keeps a page read since over an older answer of the restore', async () => {
    versions(version(2), version(1))
    const { client } = mount('?history=1')
    api.restoreDocVersion.mockImplementation(async () => {
      client.setQueryData(queryKeys.doc('p1'), page({ revisionNo: 6, contentMd: '더 새 글' }))
      return { ...page({ revisionNo: 4, contentMd: '버전 1의 글' }), restoredVersionNo: 1, keptVersionNo: null }
    })
    await press('이 버전 복원…')
    await press('버전 1로 복원')
    await waitFor(() => expect(window_()).toBeNull())
    expect(client.getQueryData<DocPage>(queryKeys.doc('p1'))?.revisionNo).toBe(6)
  })

  it('compares again after a 409 and restores only when pressed anew, from the new revision', async () => {
    versions(version(2), version(1))
    api.restoreDocVersion
      .mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale'))
      .mockResolvedValue({ ...page({ revisionNo: 5 }), restoredVersionNo: 1, keptVersionNo: null })
    await preview()
    // The other person's save is what the read after the refusal finds.
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: '남이 저장한 글' }))
    await press('버전 1로 복원')
    expect(await screen.findByText(/그사이 다른 저장이 있었습니다/)).toBeTruthy()
    await waitFor(() => expect(document.querySelector('.hview-text')?.textContent).toContain('남이'))
    expect(api.restoreDocVersion).toHaveBeenCalledTimes(1)
    await press('버전 1로 복원')
    expect(api.restoreDocVersion).toHaveBeenLastCalledWith('p1', 1, 4)
  })

  it('compares again when a save arrives while the change is looked at', async () => {
    versions(version(2), version(1))
    api.restoreDocVersion.mockResolvedValue({ ...page({ revisionNo: 5 }), restoredVersionNo: 1, keptVersionNo: null })
    const { client } = mount('?history=1')
    await press('이 버전 복원…')
    act(() => { client.setQueryData(queryKeys.doc('p1'), page({ revisionNo: 4, contentMd: '남이 저장한 글' })) })
    expect(await screen.findByText(/그사이 다른 저장이 있었습니다/)).toBeTruthy()
    await press('버전 1로 복원')
    expect(api.restoreDocVersion).toHaveBeenCalledExactlyOnceWith('p1', 1, 4)
  })

  it.each([
    ['a refusal of the server', new ApiError(409, 'other', 'x'), '복원하지 못했습니다. 문서는 바뀌지 않았습니다. 이 화면은 그대로 남습니다.'],
    ['no answer at all', new Error('down'), '복원됐는지 확인하지 못했습니다. 다시 누르면 지금 문서와 비교합니다.'],
    ['a deleted file', new ApiError(422, 'file_unusable', 'gone'), '이 버전이 가리키는 파일이 지워졌습니다. 문서는 바뀌지 않았습니다.'],
    ['a text over the limit', new ApiError(422, 'body_too_large', 'big'), '이 버전은 지금 문서에 넣을 수 있는 크기를 넘습니다. 문서는 바뀌지 않았습니다.'],
  ])('stays and says why after %s', async (_name, error, said) => {
    versions(version(2), version(1))
    api.restoreDocVersion.mockRejectedValue(error)
    await preview()
    await press('버전 1로 복원')
    expect(await screen.findByText(said)).toBeTruthy()
    expect(window_()).not.toBeNull()
    expect(await button('다시 시도')).toHaveProperty('disabled', false)
  })

  it.each([
    ['a refusal of the server', new ApiError(409, 'other', 'x'), '복원하지 못했습니다. 문서는 바뀌지 않았습니다.'],
    ['no answer at all', new Error('down'), '복원됐는지 확인하지 못했습니다.'],
    ['a conflict', new ApiError(409, 'version_conflict', 'stale'), '그사이 문서가 바뀌어 복원하지 않았습니다.'],
  ])('tells %s after the window was left, with nothing to press', async (_name, error, said) => {
    versions(version(2), version(1))
    let refuse!: () => void
    api.restoreDocVersion.mockImplementation(() => new Promise((_resolve, reject) => { refuse = () => reject(error) }))
    await preview()
    await press('버전 1로 복원')
    await act(async () => { fireEvent.click(within(window_()!).getByRole('button', { name: '닫기', hidden: true })) })
    await act(async () => { refuse() })
    expect(await screen.findByText(said)).toBeTruthy()
  })

  it('stays and offers no restore once the edit right is gone', async () => {
    versions(version(2), version(1))
    api.restoreDocVersion.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    await preview()
    api.getDoc.mockResolvedValue(page({ myRole: 'VIEWER', rights: { edit: false, manage: false } }))
    await press('버전 1로 복원')
    expect(await screen.findAllByText('이제 이 문서를 편집할 수 없습니다.')).not.toHaveLength(0)
    expect(screen.queryByRole('button', { name: /버전 1로 복원|다시 시도/, hidden: true })).toBeNull()
    expect(window_()).not.toBeNull()
  })

  it('does not say "restored" when nothing differed', async () => {
    versions(version(2), version(1))
    api.restoreDocVersion.mockResolvedValue({ ...page(), restoredVersionNo: 1, keptVersionNo: null })
    await preview()
    await press('버전 1로 복원')
    expect(await screen.findByText('현재 저장본과 같습니다. 복원할 것이 없습니다.', { selector: '[role="alert"]' })).toBeTruthy()
    expect(screen.queryByText(/복원했습니다/)).toBeNull()
    expect(window_()).not.toBeNull()
  })

  it('turns the button off for a Version equal to the saved page', async () => {
    versions(version(2, { isCurrent: true, contentMd: '지금 저장한 글' }), version(1))
    mount('?history=2')
    expect(await button('이 버전 복원…')).toHaveProperty('disabled', true)
  })

  it('waits while a draft of this page is kept, and still compares', async () => {
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:me', JSON.stringify({ v: 2, markdown: 'mine', title: '절차', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt: Date.now() }))
    versions(version(2), version(1))
    mount('?history=1')
    await waitFor(async () => expect(await button('이 버전 복원…')).toHaveProperty('disabled', true))
    expect(screen.getByText(/편집을 마치거나 취소하세요/)).toBeTruthy()
  })

  const held = () => {
    let settle!: { resolve: (value: unknown) => void; reject: (error: unknown) => void }
    api.restoreDocVersion.mockReturnValue(new Promise((resolve, reject) => { settle = { resolve, reject } }))
    return () => settle
  }
  const answer = { ...page({ revisionNo: 4, contentMd: '버전 1의 글' }), restoredVersionNo: 1, keptVersionNo: null }

  it('does not close a window opened again when the answer of an earlier restore comes late', async () => {
    versions(version(2), version(1))
    const settle = held()
    await preview()
    await press('버전 1로 복원')
    // The window's own close button, the first of the dialog; a narrow window has more than one "닫기".
    await act(async () => { fireEvent.click(window_()!.querySelector<HTMLElement>('button[aria-label="닫기"]')!) })
    await press('기록')
    expect(window_()).not.toBeNull()
    await act(async () => { settle().resolve(answer) })
    expect(window_()).not.toBeNull()
  })

  it('does not tell one\'s own restore as somebody else\'s save when the page is told before the answer', async () => {
    versions(version(2), version(1))
    const settle = held()
    const { client } = mount('?history=1')
    await press('이 버전 복원…')
    await press('버전 1로 복원')
    act(() => { client.setQueryData(queryKeys.doc('p1'), page({ revisionNo: 4, title: '바뀐 절차', contentMd: '버전 1의 글' })) })
    // The window has drawn the new page: its name stands at the top.
    await waitFor(() => expect(window_()!.textContent).toContain('바뀐 절차'))
    expect(screen.queryByText(/그사이 다른 저장이 있었습니다/)).toBeNull()
    expect(screen.queryByText(/복원할 것이 없습니다/)).toBeNull()
    expect(document.querySelector('.hview-text')?.textContent).toContain('지금')
    await act(async () => { settle().resolve(answer) })
    await waitFor(() => expect(window_()).toBeNull())
  })

  it('does not say it compared again when the new text could not be read, and offers to read it', async () => {
    versions(version(2), version(1))
    api.restoreDocVersion.mockRejectedValue(new ApiError(409, 'version_conflict', 'stale'))
    await preview()
    api.getDoc.mockRejectedValue(new ApiError(500, 'internal', 'down'))
    await press('버전 1로 복원')
    expect(await screen.findByText(/새 내용을 읽지 못했습니다/)).toBeTruthy()
    expect(screen.queryByText(/새 내용으로 다시 비교했습니다/)).toBeNull()
    expect(screen.queryByRole('button', { name: '버전 1로 복원', hidden: true })).toBeNull()
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: '남이 저장한 글' }))
    await press('새 내용 다시 읽기')
    expect(await screen.findByText(/새 내용으로 다시 비교했습니다/)).toBeTruthy()
    await press('버전 1로 복원')
    expect(api.restoreDocVersion).toHaveBeenLastCalledWith('p1', 1, 4)
    expect(api.restoreDocVersion).toHaveBeenCalledTimes(2)
  })

  it('does not call a Version the saved page from a list read before the page moved on', async () => {
    versions(version(2, { isCurrent: true, contentMd: '지금 저장한 글' }), version(1))
    const { client } = mount('?history=2')
    expect(await button('이 버전 복원…')).toHaveProperty('disabled', true)
    api.getDocVersions.mockRejectedValue(new ApiError(500, 'internal', 'down'))
    act(() => { client.setQueryData(queryKeys.doc('p1'), page({ revisionNo: 4, contentMd: '남이 저장한 글' })) })
    await waitFor(async () => expect(await button('이 버전 복원…')).toHaveProperty('disabled', false))
    expect(screen.queryByText(/복원할 것이 없습니다/)).toBeNull()
  })

  it('looks for a draft begun elsewhere when Restore is pressed', async () => {
    versions(version(2), version(1))
    await preview()
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:me', JSON.stringify({ v: 2, markdown: 'mine', title: '절차', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt: Date.now() }))
    await press('버전 1로 복원')
    expect(api.restoreDocVersion).not.toHaveBeenCalled()
    expect(screen.getAllByText(/편집을 마치거나 취소하세요/).length).toBeGreaterThan(0)
  })
})
