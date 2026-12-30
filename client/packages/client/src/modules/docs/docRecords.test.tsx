import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { DocPage, DocRecord, DocVersion } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getDoc: vi.fn(), getDocVersions: vi.fn(), getDocVersion: vi.fn(), restoreDocVersion: vi.fn(), createDocVersion: vi.fn(),
  getDocRecords: vi.fn(), getDocRecord: vi.fn(), restoreDocRecord: vi.fn(), deleteDocRecord: vi.fn(),
  getDocComments: vi.fn(), getDocParticipants: vi.fn(), getDocReferences: vi.fn(), getDocTree: vi.fn(), resolveReferences: vi.fn(),
  me: vi.fn(), getSpace: vi.fn(), listPeople: vi.fn(), serverInfo: vi.fn(), recordDocView: vi.fn(), searchDirectory: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { queryKeys } from '../../data/queryKeys'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { claimTab } from '../../app/tabDrafts'
import { DocPageView } from './DocPageView'

// Local times, so that the names of the records do not depend on the machine's time zone.
const at = (hour: number, minute: number, second = 0) => new Date(2026, 0, 5, hour, minute, second).toISOString()
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const page = (over: Partial<DocPage> = {}): DocPage => ({
  id: 'p1', workspaceId: 'w', projectId: null, parentId: null, title: '절차', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, position: 1,
  contentMd: '지금 저장한 글', revisionNo: 9, latestVersionNo: 4, hasUnversionedChanges: true, materializedAt: '', updatedAt: at(9, 41), updatedBy: 'u2',
  createdBy: 'u1', liveEditing: false, myRole: 'MANAGER', rights: { edit: true, manage: true }, ...over,
})
const version = (no: number, over: Partial<DocVersion> = {}): DocVersion => ({
  versionNo: no, title: '절차', sourceRevisionNo: no, createdBy: 'u1', createdByName: '한소라', createdAt: at(8, no), isCurrent: false,
  via: null, contentMd: `버전 ${String(no)}의 글`, ...over,
})
const record = (n: number, over: Partial<DocRecord> = {}): DocRecord => ({
  id: uuid(n), title: '절차', sourceRevisionNo: n, writtenBy: 'u1', writtenByName: '한소라', writtenVia: null, writtenAt: at(9, n),
  replacedBy: 'u2', replacedByName: '박민호', replacedVia: null, replacedAt: at(9, n + 1), reason: 'writer', contentMd: `기록 ${String(n)}의 글`, ...over,
})
const reader = { myRole: 'VIEWER', rights: { edit: false, manage: false } } as const
const notFound = () => new ApiError(404, 'not_found', 'no')
const policy = { recordedSince: new Date(2026, 0, 5).toISOString(), retentionDays: 90 }

function versions(...items: DocVersion[]) {
  api.getDocVersions.mockResolvedValue({ items, nextBefore: null })
  api.getDocVersion.mockImplementation(async (_doc: string, no: number) => items.find((item) => item.versionNo === no) ?? Promise.reject(notFound()))
}
function records(...items: DocRecord[]) {
  api.getDocRecords.mockResolvedValue({ items, nextBefore: null, ...policy })
  api.getDocRecord.mockImplementation(async (_doc: string, id: string) => items.find((item) => item.id === id) ?? Promise.reject(notFound()))
}
const mount = (search = '') => renderWithProviders(<><DocPageView workspaceId="w" docId="p1" /><NoticeHost /></>, { route: `/w/w/docs${search}`, path: '/w/:workspaceId/docs' })
const press = async (name: string | RegExp) => { const found = await screen.findByRole('button', { name, hidden: true }); await act(async () => { fireEvent.click(found) }) }
const rows = () => [...document.querySelectorAll('.hview-entry')].map((row) => row.textContent ?? '')
const names = () => [...document.querySelectorAll('.hview-entry strong')].map((name) => name.textContent)
const text = () => document.querySelector('.hview-text')?.textContent ?? ''
const base = () => (screen.getByLabelText('비교 기준') as HTMLSelectElement).value
const chosen = () => document.querySelector('.hview-entry[aria-current="true"] strong')?.textContent
const leave = () => act(async () => { fireEvent.click(screen.getByRole('dialog', { name: '버전 기록', hidden: true }).querySelector<HTMLElement>('button[aria-label="닫기"]')!) })
const MISSING = '이 기록을 찾을 수 없습니다. 지워졌거나 볼 수 없습니다.'

beforeEach(async () => {
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'ko-KR')
  sessionStorage.setItem('penfii.tab.id', 'me')
  await claimTab()
  for (const fn of Object.values(api)) fn.mockReset()
  api.getDoc.mockResolvedValue(page())
  api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
  api.getDocParticipants.mockResolvedValue([])
  api.getDocReferences.mockResolvedValue({ items: [], nextCursor: null, count: 0 })
  api.getDocTree.mockResolvedValue([])
  api.resolveReferences.mockResolvedValue([])
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.listPeople.mockResolvedValue([])
  api.serverInfo.mockResolvedValue({ limits: {} })
  // Only the date stands still: the names say "today", and nothing waits for a clock.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 5, 12) })
  versions(version(4), version(3))
  records(record(7, { replacedVia: 'Codex' }), record(6, { writtenVia: 'Claude' }), record(5, { reason: 'interval' }))
})
afterEach(() => { dismissNotice(); cleanup(); vi.useRealTimers() })

describe('the automatic records in a Doc history (PFI-357)', () => {
  it('lists them with the Versions, newest first, and says who changed the text next', async () => {
    mount('?history=current')
    await waitFor(() => expect(names()).toEqual(['현재 저장본', '오늘 오전 9:07', '오늘 오전 9:06', '오늘 오전 9:05', '버전 4', '버전 3']))
    expect(rows()[1]).toBe('오늘 오전 9:07자동Codex 앱이 고치기 직전한소라')
    expect(rows()[2]).toBe('오늘 오전 9:06자동박민호가 고치기 직전한소라 · Claude 앱을 통해')
    expect(rows()[3]).toContain('이어서 고치기 전 (10분이 지남)')
    expect(rows()[4]).not.toContain('자동')
    // Texts are read when they are chosen.
    expect(api.getDocRecord).not.toHaveBeenCalled()
  })

  it('tells two records of one minute apart', async () => {
    records(record(7, { writtenAt: at(9, 7, 40) }), record(6, { writtenAt: at(9, 7, 5) }))
    mount('?history=current')
    await waitFor(() => expect(names().slice(1, 3)).toEqual(['오늘 오전 9:07:40', '오늘 오전 9:07:05']))
  })

  it('compares the saved page with the last Version though records are newer, and any other line with the one below', async () => {
    mount('?history=current')
    await waitFor(() => expect(base()).toBe('4'))
    await press(/^오늘 오전 9:05/)
    await waitFor(() => expect(base()).toBe('4'))
    await press(/^오늘 오전 9:07/)
    await waitFor(() => expect(base()).toBe(`r${uuid(6)}`))
    await waitFor(() => expect(text()).toContain('기록'))
    expect(screen.getByRole('option', { name: '직전 기록 (오늘 오전 9:06)', hidden: true })).toBeTruthy()
  })

  it('compares the saved page with the newest record when there is no Version', async () => {
    api.getDoc.mockResolvedValue(page({ latestVersionNo: null }))
    versions()
    mount('?history=current')
    await waitFor(() => expect(base()).toBe(`r${uuid(7)}`))
    await press(/^오늘 오전 9:05/)
    expect(await screen.findByText('비교할 이전 기록이 없어 전체 내용을 보여 줍니다.')).toBeTruthy()
  })

  // PFI-348: the first comparison is with the last Version; where the saved page is that Version, with the one before it.
  it.each([['who may edit', {}], ['a reader', reader]])('compares the last Version with the one before when it is the saved page, for %s', async (_name, rights) => {
    api.getDoc.mockResolvedValue(page({ hasUnversionedChanges: false, ...rights }))
    versions(version(4, { isCurrent: true, sourceRevisionNo: 9 }), version(3))
    mount('?history=current')
    await waitFor(() => expect(base()).toBe('3'))
    await waitFor(() => expect(names()).toHaveLength('rights' in rights ? 2 : 5))
    expect(base()).toBe('3')
  })

  it('compares the first Version, where it is the saved page, with the record before it', async () => {
    api.getDoc.mockResolvedValue(page({ latestVersionNo: 1, hasUnversionedChanges: false }))
    versions(version(1, { isCurrent: true, sourceRevisionNo: 9 }))
    mount('?history=current')
    await waitFor(() => expect(base()).toBe(`r${uuid(7)}`))
  })

  it('shows the Versions, compared, while the records are read', async () => {
    let answer!: () => void
    const first = { items: [record(7), record(6), record(5)], nextBefore: null, ...policy }
    api.getDocRecords.mockImplementation(() => new Promise((resolve) => { answer = () => resolve(first) }))
    mount('?history=4')
    await waitFor(() => expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3']))
    await waitFor(() => expect(text()).toContain('버전'))
    expect(base()).toBe('3')
    await act(async () => { answer() })
    await waitFor(() => expect(names()).toHaveLength(6))
  })

  it('shows the Versions only, as without records, and keeps the choice in this browser', async () => {
    mount('?history=current')
    await waitFor(() => expect(names()).toHaveLength(6))
    await press('버전만')
    expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3'])
    cleanup()
    api.getDocRecords.mockClear()
    mount('?history=4')
    await waitFor(() => expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3']))
    await waitFor(() => expect(base()).toBe('3'))
    expect(api.getDocRecords).not.toHaveBeenCalled()
    cleanup()
    // A record in the address is shown all the same, and the kept choice stays.
    mount(`?history=r${uuid(6)}`)
    await waitFor(() => expect(chosen()).toBe('오늘 오전 9:06'))
    expect(screen.getByRole('button', { name: '모두', hidden: true }).getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem('penfii.history.show')).toBe('versions')
    await press('버전만')
    await waitFor(() => expect(chosen()).toBe('현재 저장본'))
    expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3'])
  })

  it.each([
    [90, '자동 기록은 1월 5일부터 있고 90일 동안 남습니다. 그 전에 저장한 내용은 버전으로 만든 것만 있습니다.'],
    [30, '자동 기록은 1월 5일부터 있고 30일 동안 남습니다. 그 전에 저장한 내용은 버전으로 만든 것만 있습니다.'],
    [0, '자동 기록은 1월 5일부터 남습니다. 그 전에 저장한 내용은 버전으로 만든 것만 있습니다.'],
  ])('says since when and how long they are kept (%i days)', async (retentionDays, said) => {
    api.getDocRecords.mockResolvedValue({ items: [record(7)], nextBefore: null, ...policy, retentionDays })
    mount('?history=current')
    expect(await screen.findByText(said)).toBeTruthy()
  })

  it('reads on until the line below the chosen one is known', async () => {
    const all = [record(7), record(6), record(5)]
    api.getDocRecords.mockImplementation(async (_doc: string, before?: string) => (before
      ? { items: all.slice(2), nextBefore: null, ...policy } : { items: all.slice(0, 2), nextBefore: 'next', ...policy }))
    mount('?history=current')
    // Nothing is shown below the point the records were read to: a gap would read as "nothing was kept".
    await waitFor(() => expect(names()).toEqual(['현재 저장본', '오늘 오전 9:07', '오늘 오전 9:06']))
    expect(api.getDocRecords).toHaveBeenCalledTimes(1)
    await press(/^오늘 오전 9:06/)
    await waitFor(() => expect(base()).toBe(`r${uuid(5)}`))
    // The first page is short; who reads on gets long ones.
    expect(api.getDocRecords.mock.calls).toEqual([['p1', undefined, undefined], ['p1', 'next', 200]])
    expect(names()).toHaveLength(6)
  })

  it('says so when the line below cannot be read, and tries again when asked', async () => {
    api.getDocRecords.mockImplementation(async (_doc: string, before?: string) => {
      if (before) throw new ApiError(500, 'internal', 'down')
      return { items: [record(7)], nextBefore: 'next', ...policy }
    })
    mount('?history=current')
    await press(/^오늘 오전 9:07/)
    const retry = await screen.findByRole('button', { name: '다시 시도', hidden: true })
    const asked = api.getDocRecords.mock.calls.length
    api.getDocRecords.mockImplementation(async () => ({ items: [record(5)], nextBefore: null, ...policy }))
    await act(async () => { fireEvent.click(retry) })
    await waitFor(() => expect(base()).toBe(`r${uuid(5)}`))
    expect(api.getDocRecords.mock.calls.length).toBe(asked + 1)
  })

  it('still shows the Versions when the records cannot be read', async () => {
    api.getDocRecords.mockRejectedValue(new ApiError(500, 'internal', 'down'))
    mount('?history=current')
    expect(await screen.findByText('자동 기록을 불러오지 못했습니다')).toBeTruthy()
    expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3'])
    await waitFor(() => expect(base()).toBe('4'))
  })
})

describe('who may see the automatic records (PFI-357)', () => {
  it('shows a reader nothing of them and asks the server for nothing', async () => {
    api.getDoc.mockResolvedValue(page(reader))
    mount('?history=current')
    await waitFor(() => expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3']))
    expect(document.querySelector('.hview')!.textContent).not.toContain('자동')
    expect(screen.queryByRole('group', { name: '보일 기록', hidden: true })).toBeNull()
    await press(/^버전 4/)
    await waitFor(() => expect(base()).toBe('3'))
    expect(api.getDocRecords).not.toHaveBeenCalled()
    expect(api.getDocRecord).not.toHaveBeenCalled()
  })

  it('says one sentence for a record that is deleted and for one that may not be seen', async () => {
    mount(`?history=r${uuid(99)}`)
    expect(await screen.findByText(MISSING)).toBeTruthy()
    await waitFor(() => expect(names()).toHaveLength(6))
    cleanup()
    api.getDocRecord.mockClear()
    api.getDoc.mockResolvedValue(page(reader))
    mount(`?history=r${uuid(7)}`)
    expect(await screen.findByText(MISSING)).toBeTruthy()
    expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3'])
    expect(api.getDocRecord).not.toHaveBeenCalled()
    cleanup()
    mount('?history=rabc')
    expect(await screen.findByText(MISSING)).toBeTruthy()
  })

  const cached = (client: { getQueryCache: () => { getAll: () => { queryKey: readonly unknown[]; state: { data: unknown } }[] } }) => client.getQueryCache().getAll()
    .filter((query) => ['doc-records', 'doc-record'].includes(String(query.queryKey[0])) && query.state.data !== undefined)

  it('takes them from the screen and the cache at once when the right to edit ends', async () => {
    const { client } = mount(`?history=r${uuid(7)}`)
    await waitFor(() => expect(text()).toContain('기록 '))
    expect(cached(client).length).toBeGreaterThan(0)
    act(() => { client.setQueryData(queryKeys.doc('p1'), page(reader)) })
    await waitFor(() => expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3']))
    expect(text()).toContain(MISSING)
    expect(text()).not.toContain('의 글')
    expect(cached(client)).toEqual([])
  })

  it('takes them away when the server refuses them before the page says that the right has ended', async () => {
    const { client } = mount('?history=current')
    await waitFor(() => expect(names()).toHaveLength(6))
    api.getDocRecords.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    api.getDoc.mockResolvedValue(page(reader))
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.docRecords('p1') }) })
    await waitFor(() => expect(names()).toEqual(['현재 저장본', '버전 4', '버전 3']))
    expect(cached(client)).toEqual([])
    await waitFor(() => expect(client.getQueryData<DocPage>(queryKeys.doc('p1'))?.rights.edit).toBe(false))
    expect(screen.queryByText('자동 기록을 불러오지 못했습니다')).toBeNull()
  })

  it('keeps nothing of them once the window is closed', async () => {
    const { client } = mount('?history=current')
    await waitFor(() => expect(names()).toHaveLength(6))
    await leave()
    await waitFor(() => expect(cached(client)).toEqual([]))
  })
})

describe('restoring an automatic record (PFI-357)', () => {
  const answer = { ...page({ revisionNo: 10, contentMd: '기록 7의 글' }), restoredRecordId: uuid(7), keptVersionNo: 5 }

  it('shows the change first and speaks of the time', async () => {
    api.restoreDocRecord.mockResolvedValue(answer)
    mount(`?history=r${uuid(7)}`)
    await press('이 기록 복원…')
    expect(await screen.findByText('오늘 오전 9:07의 내용으로 복원하면 이렇게 바뀝니다')).toBeTruthy()
    expect(screen.getByText('지금 저장본을 먼저 버전 5로 남긴 뒤 오늘 오전 9:07의 내용으로 복원합니다.')).toBeTruthy()
    expect(text()).toContain('지금')
    await press('이 내용으로 복원')
    expect(api.restoreDocRecord).toHaveBeenCalledExactlyOnceWith('p1', uuid(7), 9)
    expect(await screen.findByText('오늘 오전 9:07의 내용을 복원했습니다. 이전 문서는 버전 5로 남겼습니다.')).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '버전 기록', hidden: true })).toBeNull()
  })

  it('compares again when somebody saves meanwhile, and restores only when pressed anew', async () => {
    api.restoreDocRecord.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale')).mockResolvedValue(answer)
    mount(`?history=r${uuid(7)}`)
    await press('이 기록 복원…')
    api.getDoc.mockResolvedValue(page({ revisionNo: 11, contentMd: '남이 저장한 글' }))
    await press('이 내용으로 복원')
    expect(await screen.findByText(/그사이 다른 저장이 있었습니다/)).toBeTruthy()
    await waitFor(() => expect(text()).toContain('남이'))
    expect(api.restoreDocRecord).toHaveBeenCalledTimes(1)
    await press('이 내용으로 복원')
    expect(api.restoreDocRecord).toHaveBeenLastCalledWith('p1', uuid(7), 11)
  })

  it('says that the record is not there when it was deleted before the restore', async () => {
    api.restoreDocRecord.mockRejectedValue(notFound())
    mount(`?history=r${uuid(7)}`)
    await press('이 기록 복원…')
    records(record(6), record(5))
    await press('이 내용으로 복원')
    expect(await screen.findByText(MISSING)).toBeTruthy()
    expect(names()).not.toContain('오늘 오전 9:07')
    expect(document.querySelector('.hview')!.contains(document.activeElement)).toBe(true)
  })

  it('does not come back by itself when the right to edit does', async () => {
    const { client } = mount(`?history=r${uuid(7)}`)
    await press('이 기록 복원…')
    act(() => { client.setQueryData(queryKeys.doc('p1'), page(reader)) })
    await screen.findByText(MISSING)
    act(() => { client.setQueryData(queryKeys.doc('p1'), page()) })
    expect(await screen.findByRole('button', { name: '이 기록 복원…', hidden: true })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '이 내용으로 복원', hidden: true })).toBeNull()
  })

  it.each([
    ['a record deleted meanwhile', notFound(), '복원하지 못했습니다. 문서는 바뀌지 않았습니다.'],
    ['no answer at all', new Error('down'), '복원됐는지 확인하지 못했습니다.'],
  ])('tells %s to who has left the window', async (_name, error, said) => {
    let refuse!: () => void
    api.restoreDocRecord.mockImplementation(() => new Promise((_resolve, reject) => { refuse = () => reject(error) }))
    mount(`?history=r${uuid(7)}`)
    await press('이 기록 복원…')
    await press('이 내용으로 복원')
    await leave()
    await act(async () => { refuse() })
    expect(await screen.findByText(said)).toBeTruthy()
  })

  it('does not move what is being read when a save makes a new record', async () => {
    const { client } = mount('?history=current')
    await waitFor(() => expect(names()).toHaveLength(6))
    records(record(9), record(7), record(6), record(5))
    api.getDocRecords.mockClear()
    act(() => { client.setQueryData(queryKeys.doc('p1'), page({ revisionNo: 10, contentMd: '남이 저장한 글' })) })
    await waitFor(() => expect(api.getDocRecords).toHaveBeenCalledTimes(1))
    expect(names()).not.toContain('오늘 오전 9:09')
    await press('다시 비교')
    await waitFor(() => expect(names()[1]).toBe('오늘 오전 9:09'))
  })
})

describe('deleting one automatic record (PFI-357)', () => {
  const ask = async () => {
    await press('이 기록에 할 수 있는 일')
    await act(async () => { fireEvent.click(await screen.findByRole('menuitem', { name: '기록 지우기', hidden: true })) })
    return screen.findByRole('dialog', { name: '이 자동 기록을 지울까요?', hidden: true })
  }

  it('asks, deletes, and goes to the line below', async () => {
    api.deleteDocRecord.mockResolvedValue(undefined)
    mount(`?history=r${uuid(6)}`)
    const question = await ask()
    expect(question.textContent).toContain('오늘 오전 9:06에 저장한 내용을 이력에서 지웁니다. 되돌릴 수 없습니다.')
    expect(question.textContent).toContain('같은 글이 다른 기록, 버전, 지금 문서에 있으면 거기에는 남습니다. 백업에는 백업을 지울 때까지 남습니다.')
    expect(api.deleteDocRecord).not.toHaveBeenCalled()
    records(record(7), record(5))
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: '기록 지우기', hidden: true })) })
    expect(api.deleteDocRecord).toHaveBeenCalledExactlyOnceWith('p1', uuid(6))
    await waitFor(() => expect(chosen()).toBe('오늘 오전 9:05'))
    expect(names()).toEqual(['현재 저장본', '오늘 오전 9:07', '오늘 오전 9:05', '버전 4', '버전 3'])
    expect(document.activeElement).toBe(document.querySelector('.hview-entry[aria-current="true"]'))
    expect(screen.queryByRole('option', { name: /9:06/, hidden: true })).toBeNull()
  })

  it('reads the list again and says so when somebody else deleted it first', async () => {
    api.deleteDocRecord.mockRejectedValue(notFound())
    mount(`?history=r${uuid(6)}`)
    const question = await ask()
    records(record(7), record(5))
    api.getDocRecords.mockClear()
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: '기록 지우기', hidden: true })) })
    expect(await screen.findByText(MISSING)).toBeTruthy()
    expect(api.getDocRecords).toHaveBeenCalled()
    expect(text()).not.toContain('의 글')
    expect(names()).not.toContain('오늘 오전 9:06')
  })

  it('is over when the right to edit ends, and does not come back with it', async () => {
    const { client } = mount(`?history=r${uuid(6)}`)
    await ask()
    act(() => { client.setQueryData(queryKeys.doc('p1'), page(reader)) })
    await screen.findByText(MISSING)
    expect(screen.queryByRole('dialog', { name: '이 자동 기록을 지울까요?', hidden: true })).toBeNull()
    expect(document.querySelector('.hview')!.contains(document.activeElement)).toBe(true)
    act(() => { client.setQueryData(queryKeys.doc('p1'), page()) })
    expect(await screen.findByRole('button', { name: '이 기록에 할 수 있는 일', hidden: true })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '이 자동 기록을 지울까요?', hidden: true })).toBeNull()
  })

  it('says why it can no longer be pressed when the person stops being a manager', async () => {
    const { client } = mount(`?history=r${uuid(6)}`)
    const question = await ask()
    act(() => { client.setQueryData(queryKeys.doc('p1'), page({ myRole: 'EDITOR', rights: { edit: true, manage: false } })) })
    expect((await within(question).findByRole('alert', { hidden: true })).textContent).toBe('문서 관리자만 자동 기록을 지울 수 있습니다.')
    expect(within(question).getByRole('button', { name: '기록 지우기', hidden: true })).toHaveProperty('disabled', true)
  })

  it.each([['no answer', new Error('down')], ['a failure of the server', new ApiError(503, 'unavailable', 'down')]])('does not claim to know after %s, and a record that is then missing was deleted', async (_name, error) => {
    api.deleteDocRecord.mockRejectedValueOnce(error).mockRejectedValue(notFound())
    mount(`?history=r${uuid(6)}`)
    const question = await ask()
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: '기록 지우기', hidden: true })) })
    expect(within(question).getByRole('alert').textContent).toBe('기록이 지워졌는지 확인하지 못했습니다. 다시 시도해 주세요.')
    records(record(7), record(5))
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: '다시 시도', hidden: true })) })
    expect(await screen.findByText('자동 기록을 지웠습니다.')).toBeTruthy()
    await waitFor(() => expect(chosen()).toBe('오늘 오전 9:05'))
  })

  it('stays, says why and can be pressed again after a refusal', async () => {
    api.deleteDocRecord.mockRejectedValueOnce(new ApiError(429, 'rate_limited', 'slow down')).mockResolvedValue(undefined)
    mount(`?history=r${uuid(6)}`)
    const question = await ask()
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: '기록 지우기', hidden: true })) })
    expect(within(question).getByRole('alert').textContent).toBe('기록을 지우지 못했습니다. 다시 시도해 주세요.')
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: '다시 시도', hidden: true })) })
    await waitFor(() => expect(chosen()).toBe('오늘 오전 9:05'))
  })

  it.each([
    ['refused', new ApiError(429, 'rate_limited', 'slow down'), '기록을 지우지 못했습니다. 다시 시도해 주세요.'],
    ['never answered', new Error('down'), '기록이 지워졌는지 확인하지 못했습니다. 다시 시도해 주세요.'],
    ['too late', notFound(), MISSING],
  ])('tells who has left the window when the deletion was %s', async (_name, error, said) => {
    let refuse!: () => void
    api.deleteDocRecord.mockImplementation(() => new Promise((_resolve, reject) => { refuse = () => reject(error) }))
    mount(`?history=r${uuid(6)}`)
    const question = await ask()
    await act(async () => { fireEvent.click(within(question).getByRole('button', { name: '기록 지우기', hidden: true })) })
    await leave()
    await act(async () => { refuse() })
    expect(await screen.findByText(said)).toBeTruthy()
  })

  it('is offered to a manager only, and never for a Version', async () => {
    mount('?history=4')
    await screen.findByRole('button', { name: '이 버전 복원…', hidden: true })
    expect(screen.queryByRole('button', { name: '이 기록에 할 수 있는 일', hidden: true })).toBeNull()
    cleanup()
    api.getDoc.mockResolvedValue(page({ myRole: 'EDITOR', rights: { edit: true, manage: false } }))
    mount(`?history=r${uuid(6)}`)
    await screen.findByRole('button', { name: '이 기록 복원…', hidden: true })
    expect(screen.queryByRole('button', { name: '이 기록에 할 수 있는 일', hidden: true })).toBeNull()
  })
})
