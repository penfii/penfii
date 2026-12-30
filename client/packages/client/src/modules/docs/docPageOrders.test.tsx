import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { QueryClient } from '@tanstack/react-query'
import { RouterProvider, createMemoryRouter } from 'react-router'
import type { DocPage } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getDocTree: vi.fn(), createDoc: vi.fn(), updateDoc: vi.fn(), moveDoc: vi.fn(), deleteDoc: vi.fn(), getDoc: vi.fn(),
  getDocComments: vi.fn(), createDocComment: vi.fn(), editDocComment: vi.fn(), deleteDocComment: vi.fn(),
  saveDoc: vi.fn(), restoreDocVersion: vi.fn(), createDocVersion: vi.fn(), getDocVersions: vi.fn(), getDocVersion: vi.fn(),
  getDocParticipants: vi.fn(), searchDirectory: vi.fn(), resolveReferences: vi.fn(), getDocTemplates: vi.fn(), getDocReferences: vi.fn(), me: vi.fn(),
  convertMarkdown: vi.fn(), referenceCandidates: vi.fn(), serverInfo: vi.fn(), getSpace: vi.fn(), previewMoveDoc: vi.fn(), recordDocView: vi.fn(), listPeople: vi.fn(),
  setDocVisibility: vi.fn(), createDocTemplate: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocPageView } from './DocPageView'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { createQueryClient } from '../../data/queryClient'
import { claimTab } from '../../app/tabDrafts'

const page = (over: Partial<DocPage> = {}): DocPage => ({
  id: 'p1', workspaceId: 'w', projectId: null, parentId: null, title: '회의록', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, position: 1,
  contentMd: '', revisionNo: 3, latestVersionNo: 2, hasUnversionedChanges: true, materializedAt: '', updatedAt: '2026-10-22T00:00:00Z', updatedBy: null, createdBy: 'u1',
  liveEditing: false, myRole: 'MANAGER', rights: { edit: true, manage: true }, ...over,
})
const STORED = 'penfii.doc.editDraft.v2:u1:p1:me'
const stored = () => JSON.parse(localStorage.getItem(STORED) ?? 'null') as { title: string; markdown: string; baseRevision: number } | null

beforeEach(async () => {
  localStorage.setItem('penfii.locale', 'ko-KR')
  for (const key of Object.keys(localStorage)) if (key.startsWith('penfii.doc.editDraft.v2:')) localStorage.removeItem(key)
  sessionStorage.setItem('penfii.tab.id', 'me')
  await claimTab()
  for (const fn of Object.values(api)) fn.mockReset()
  api.getDocTree.mockResolvedValue([])
  api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
  api.getDocTemplates.mockResolvedValue([])
  api.resolveReferences.mockResolvedValue([])
  api.referenceCandidates.mockResolvedValue({ tickets: [], docs: [] })
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.getDocReferences.mockResolvedValue({ items: [], nextCursor: null, count: 0 })
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.listPeople.mockResolvedValue([])
  api.getDoc.mockResolvedValue(page({ contentMd: 'start' }))
})
afterEach(() => { dismissNotice(); cleanup(); vi.restoreAllMocks() })

const body = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } })

/** A call that is answered when the test says. */
function held<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, answer: (value: T) => act(async () => { resolve(value) }) }
}

function mount(props: { startEditing?: boolean; onEditStarted?: () => void } = {}, client?: QueryClient) {
  return renderWithProviders(<><DocPageView workspaceId="w" docId="p1" {...props} /><NoticeHost /></>, { route: '/w/w/docs', path: '/w/:workspaceId/docs', client })
}

async function edit() {
  mount()
  fireEvent.click(await screen.findByRole('button', { name: '편집' }))
  await screen.findByRole('textbox', { name: '문서 본문' })
}

const CONFLICT = '다른 사람이 먼저 이 문서를 저장했습니다'
const refused = () => new ApiError(409, 'version_conflict', 'conflict')

/** A save refused because someone else saved `latest` first: the comparison is open. */
async function conflict(mine: string, latest: DocPage) {
  api.saveDoc.mockRejectedValueOnce(refused())
  await edit()
  type(body(), mine)
  api.getDoc.mockResolvedValue(latest)
  fireEvent.click(screen.getByRole('button', { name: '저장' }))
  return screen.findByRole('region', { name: CONFLICT })
}

async function overwriteNow(panel: HTMLElement) {
  fireEvent.click(within(panel).getByRole('button', { name: '덮어쓰기…' }))
  const dialog = await screen.findByRole('dialog')
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '버전으로 남기고 덮어쓰기' })) })
}

/** A draft of the page kept by `tab` (this one is "me"). */
const keep = (tab: string, markdown: string) => localStorage.setItem(`penfii.doc.editDraft.v2:u1:p1:${tab}`, JSON.stringify({ v: 2, markdown, title: '회의록', baseRevision: 3, baseMarkdown: 'start', restoredFrom: null, staleRestricted: 0, savedAt: Date.now() }))

describe('a save that is on its way', () => {
  it('is not sent a second time by Save or Ctrl+S', async () => {
    const save = held<DocPage>()
    api.saveDoc.mockReturnValue(save.promise)
    await edit()
    type(body(), 'one')
    // Twice before the screen is drawn again, as a key held down does: only save() itself can refuse the second.
    act(() => {
      fireEvent.keyDown(document, { key: 's', ctrlKey: true })
      fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    })
    type(body(), 'one two')
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    fireEvent.keyDown(body(), { key: 'Enter', ctrlKey: true })
    fireEvent.click(screen.getByRole('button', { name: '저장 중' }))
    expect(api.saveDoc).toHaveBeenCalledTimes(1)
  })

  it('leaves the editor closed when the person discarded before its answer, and the page shows what was saved', async () => {
    const save = held<DocPage>()
    api.saveDoc.mockReturnValue(save.promise)
    await edit()
    type(body(), 'one')
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    fireEvent.keyDown(body(), { key: 'Escape' })
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '버리고 나가기' }))
    await screen.findByRole('button', { name: '편집' })
    await save.answer(page({ contentMd: 'one', revisionNo: 4 }))
    expect(screen.queryByRole('textbox', { name: '문서 본문' })).toBeNull()
    expect(await screen.findByText('one')).toBeTruthy()
    expect(stored()).toBeNull()
  })
})

describe('the comparison with what someone else saved', () => {
  const theirs = page({ revisionNo: 4, contentMd: 'theirs' })

  it('says that there was another save when the next try meets a newer one', async () => {
    const panel = await conflict('mine', theirs)
    expect(within(panel).queryByText(/그 사이 또 다른 저장이/)).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: '내 초안 유지' }))
    api.saveDoc.mockRejectedValueOnce(refused())
    api.getDoc.mockResolvedValue(page({ revisionNo: 5, contentMd: 'theirs again' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    expect(await screen.findByText(/그 사이 또 다른 저장이/)).toBeTruthy()
  })

  it('saves nothing when keeping their text as a Version meets a newer save, and loads that one', async () => {
    const panel = await conflict('mine', theirs)
    api.createDocVersion.mockRejectedValue(refused())
    api.getDoc.mockResolvedValue(page({ revisionNo: 5, contentMd: 'theirs again' }))
    await overwriteNow(panel)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await screen.findByText(/그 사이 또 다른 저장이/)).toBeTruthy()
    expect(api.saveDoc).toHaveBeenCalledTimes(1)
    expect(body().value).toBe('mine')
  })

  it('saves nothing when their text cannot be kept as a Version, and says so in the question that stays open', async () => {
    const panel = await conflict('mine', theirs)
    api.createDocVersion.mockRejectedValue(new ApiError(500, 'internal', 'down'))
    await overwriteNow(panel)
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('alert').textContent).toMatch(/버전으로 남기지 못해 덮어쓰지 않았습니다/)
    expect(api.saveDoc).toHaveBeenCalledTimes(1)
    expect(body().value).toBe('mine')
    // Asked again, the question starts without the old failure.
    fireEvent.click(within(dialog).getByRole('button', { name: '취소' }))
    fireEvent.click(within(panel).getByRole('button', { name: '덮어쓰기…' }))
    expect(within(await screen.findByRole('dialog')).queryByRole('alert')).toBeNull()
  })

  it('offers only the choice by side when the texts are too different to match by lines', async () => {
    const lines = (of: string) => Array.from({ length: 1100 }, (_, n) => `${of} ${n}`).join('\n')
    api.getDoc.mockResolvedValue(page({ contentMd: lines('base') }))
    const panel = await conflict(lines('mine'), page({ revisionNo: 4, contentMd: lines('theirs') }))
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    expect(await screen.findByText(/두 글이 너무 많이 달라/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: '최신 위에 다시 적용' })).toBeNull()
    expect(body().value).toBe(lines('mine'))
  })
})

describe('starting to edit', () => {
  it('takes a closed tab\'s draft over once for two presses on it', async () => {
    keep('tab9', 'kept words')
    mount()
    const button = await screen.findByRole('button', { name: '이어서 편집' })
    const request = vi.spyOn(navigator.locks, 'request')
    fireEvent.click(button)
    fireEvent.click(button)
    await screen.findByRole('textbox', { name: '문서 본문' })
    expect(request.mock.calls.filter(([name]) => String(name).startsWith('penfii.adopt:'))).toHaveLength(1)
    expect(body().value).toBe('kept words')
    expect(screen.queryByText(/초안을 가져오지 못했습니다/)).toBeNull()
  })

  it('opens the editor once for an address that asks for it, and says that it did', async () => {
    const started = vi.fn()
    const client = createQueryClient()
    mount({ startEditing: true, onEditStarted: started }, client)
    await screen.findByRole('textbox', { name: '문서 본문' })
    fireEvent.click(screen.getByRole('button', { name: '편집 종료' }))
    await screen.findByRole('button', { name: '편집' })
    // The page is read again while the address still asks: it does not open a second time.
    api.getDoc.mockResolvedValue(page({ contentMd: 'start', title: '새 제목', revisionNo: 4 }))
    await act(async () => { await client.invalidateQueries({ queryKey: ['doc', 'p1'] }) })
    await screen.findByRole('heading', { name: '새 제목' })
    expect(screen.queryByRole('textbox', { name: '문서 본문' })).toBeNull()
    expect(started).toHaveBeenCalledTimes(1)
  })

  it('leaves a closed tab\'s draft where it is when it cannot be taken over, and says so', async () => {
    keep('tab9', 'kept words')
    const write = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === STORED) throw new DOMException('full', 'QuotaExceededError')
      write.call(this, key, value)
    })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: '이어서 편집' }))
    expect(await screen.findByText(/초안을 가져오지 못했습니다/)).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: '문서 본문' })).toBeNull()
    expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:tab9')).toContain('kept words')
  })

  it('does not put back a draft that names something the person can no longer open, and can start without it', async () => {
    keep('me', 'see [it](penfii:ticket/10000000-0000-4000-8000-000000000001)')
    mount()
    fireEvent.click(await screen.findByRole('button', { name: '이어서 편집' }))
    expect(await screen.findByText(/일부 참조를 더 이상 열 수 없습니다/)).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: '문서 본문' })).toBeNull()
    expect(stored()?.markdown).toContain('see [it]')
    fireEvent.click(screen.getByRole('button', { name: '초안을 버리고 최신 내용 편집' }))
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })).value).toBe('start')
    expect(stored()).toBeNull()
  })
})

describe('leaving the tab', () => {
  const asked = () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }

  it('is asked about while there is an unsaved draft, and not otherwise', async () => {
    await edit()
    expect(asked()).toBe(false)
    type(body(), 'one')
    expect(asked()).toBe(true)
    type(body(), 'start')
    expect(asked()).toBe(false)
  })
})

describe('full width', () => {
  it('goes back to what it was, and says so, when the change is refused and the page cannot be read again', async () => {
    api.updateDoc.mockRejectedValue(new ApiError(403, 'forbidden', 'x'))
    mount()
    await screen.findByRole('button', { name: '편집' })
    api.getDoc.mockRejectedValue(new Error('down'))
    fireEvent.click(screen.getByRole('button', { name: '더보기' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '전체 너비' }))
    expect(await screen.findByText(/레이아웃을 저장하지 못했습니다/)).toBeTruthy()
    expect(api.updateDoc).toHaveBeenCalledWith('p1', { fullWidth: true })
    expect(document.querySelector('.doc-page')?.classList.contains('is-wide')).toBe(false)
  })
})

describe('what is done with the page as it is read, when the server says no', () => {
  async function read() {
    mount()
    await screen.findByRole('button', { name: '편집' })
  }

  it('says that the page changed under a Version, and reads it again', async () => {
    api.createDocVersion.mockRejectedValue(refused())
    await read()
    const reads = api.getDoc.mock.calls.length
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '버전 만들기' })) })
    expect(await screen.findByText(/문서가 바뀌었습니다/)).toBeTruthy()
    expect(api.getDoc.mock.calls.length).toBeGreaterThan(reads)
  })

  it('says that a Version could not be made, and can be asked again', async () => {
    api.createDocVersion.mockRejectedValue(new ApiError(403, 'forbidden', 'x'))
    await read()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '버전 만들기' })) })
    expect(await screen.findByText('버전을 만들지 못했습니다')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '버전 만들기' }).disabled).toBe(false)
  })

  it('claims nothing about a Version whose answer was lost', async () => {
    api.createDocVersion.mockRejectedValue(new TypeError('Failed to fetch'))
    await read()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '버전 만들기' })) })
    expect(await screen.findByText(/처리되었는지 알 수 없습니다/)).toBeTruthy()
    expect(screen.queryByText('버전을 만들지 못했습니다')).toBeNull()
  })

  it('closes the template question when the template was made, and says so and stays when it was not', async () => {
    api.createDocTemplate.mockRejectedValueOnce(new Error('down')).mockResolvedValue({})
    await read()
    fireEvent.click(screen.getByRole('button', { name: '더보기' }))
    fireEvent.click(screen.getByRole('button', { name: '템플릿으로 저장' }))
    const create = () => act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '만들기' })) })
    await create()
    expect(await screen.findByText(/만들어졌는지 알 수 없습니다.*먼저 목록에서 확인해 주세요/)).toBeTruthy()
    await create()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.createDocTemplate).toHaveBeenCalledTimes(2)
  })

  it('says that a Version could not be restored', async () => {
    api.restoreDocVersion.mockRejectedValue(new ApiError(409, 'other', 'x'))
    api.getDocVersion.mockResolvedValue({ versionNo: 1, title: '첫 제목', contentMd: 'old', sourceRevisionNo: 1, createdBy: 'u1', createdByName: 'Alice', createdAt: '2026-01-01T00:00:00Z', isCurrent: false })
    api.getDocVersions.mockResolvedValue({ items: [{ versionNo: 1, title: '첫 제목', sourceRevisionNo: 1, createdBy: 'u1', createdByName: 'Alice', createdAt: '2026-01-01T00:00:00Z', isCurrent: false }], nextBefore: null })
    await read()
    fireEvent.click(screen.getByRole('button', { name: '기록' }))
    fireEvent.click(await screen.findByRole('button', { name: /버전 1/, hidden: true }))
    fireEvent.click(await screen.findByRole('button', { name: '이 버전 복원…', hidden: true }))
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: '버전 1로 복원', hidden: true })) })
    expect(await screen.findByText('복원하지 못했습니다. 문서는 바뀌지 않았습니다. 이 화면은 그대로 남습니다.')).toBeTruthy()
  })
})

describe('leaving an edit through the app (PFI-307)', () => {
  /** A data router: the question before a navigation needs one. */
  let router: ReturnType<typeof createMemoryRouter>
  function mountRoutes() {
    router = createMemoryRouter([
      { path: '/w/:workspaceId/docs', element: <DocPageView workspaceId="w" docId="p1" /> },
      { path: '/elsewhere', element: <p>elsewhere</p> },
    ], { initialEntries: ['/w/w/docs'] })
    renderWithProviders(<RouterProvider router={router} />)
  }
  it('drops this tab\'s draft when the person chooses to discard it, and leaves another tab\'s', async () => {
    mountRoutes()
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('textbox', { name: '문서 본문' })
    // Written after this edit began, so it is not the one this tab took over.
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:other', JSON.stringify({ v: 2, markdown: 'other tab', title: '회의록', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt: Date.now() }))
    type(body(), 'mine, to be discarded')
    expect(stored()?.markdown).toBe('mine, to be discarded')
    await act(async () => { await router.navigate('/elsewhere') })
    fireEvent.click(await screen.findByRole('button', { name: '버리고 이동' }))
    await screen.findByText('elsewhere')
    expect(stored()).toBeNull()
    expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:other')).toContain('other tab')
    // Going back does not offer what was discarded.
    await act(async () => { await router.navigate(-1) })
    await screen.findByRole('button', { name: '편집' })
    expect(stored()).toBeNull()
  })
})
