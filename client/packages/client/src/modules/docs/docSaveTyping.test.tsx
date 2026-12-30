import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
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
import { DraftDoc } from './DraftDoc'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { claimTab } from '../../app/tabDrafts'

const page = (over: Partial<DocPage> = {}): DocPage => ({
  id: 'p1', workspaceId: 'w', projectId: null, parentId: null, title: '회의록', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, position: 1,
  contentMd: '', revisionNo: 3, latestVersionNo: 2, hasUnversionedChanges: true, materializedAt: '', updatedAt: '', updatedBy: null, createdBy: 'u1',
  liveEditing: false, myRole: 'MANAGER', rights: { edit: true, manage: true }, ...over,
})
const STORED = 'penfii.doc.editDraft.v2:u1:p1:me'
const stored = () => JSON.parse(localStorage.getItem(STORED) ?? 'null') as { title: string; markdown: string; baseRevision: number } | null

beforeEach(async () => {
  localStorage.setItem('penfii.locale', 'ko-KR')
  localStorage.removeItem(STORED)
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
afterEach(() => { dismissNotice(); cleanup() })

const body = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
const title = () => screen.getByRole<HTMLInputElement>('textbox', { name: '문서 제목' })
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } })

/** The next save is answered when the test says, with what was sent. */
function holdSave() {
  let release = () => undefined as void
  api.saveDoc.mockImplementationOnce((_id: string, input: { expectedRevisionNo: number; title: string; contentMd: string }) => new Promise<DocPage>((resolve) => {
    release = () => resolve(page({ title: input.title, contentMd: input.contentMd, revisionNo: input.expectedRevisionNo + 1 }))
  }))
  return () => act(async () => { release() })
}

const mountPage = () => renderWithProviders(<><DocPageView workspaceId="w" docId="p1" /><NoticeHost /></>, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })

async function edit() {
  mountPage()
  fireEvent.click(await screen.findByRole('button', { name: '편집' }))
  await screen.findByRole('textbox', { name: '문서 본문' })
}

/** The next save sends what is on screen, from the revision the answered save made. */
async function savedNext(expected: { title?: string; contentMd?: string; expectedRevisionNo: number }) {
  api.saveDoc.mockResolvedValue(page({ revisionNo: 9 }))
  fireEvent.click(screen.getByRole('button', { name: '저장' }))
  await waitFor(() => expect(api.saveDoc).toHaveBeenLastCalledWith('p1', expect.objectContaining(expected)))
}

describe('what is typed while a Doc is being saved', () => {
  it('stays in the title, in this browser, and is saved next', async () => {
    await edit()
    type(title(), '회의록 1')
    const answer = holdSave()
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    type(title(), '회의록 12')
    await answer()
    expect(title().value).toBe('회의록 12')
    expect(stored()).toMatchObject({ title: '회의록 12', baseRevision: 4 })
    await savedNext({ title: '회의록 12', expectedRevisionNo: 4 })
  })

  it('stays in the body, in this browser, and is saved next', async () => {
    await edit()
    type(body(), 'one')
    const answer = holdSave()
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    type(body(), 'one two')
    await answer()
    expect(body().value).toBe('one two')
    expect(stored()).toMatchObject({ markdown: 'one two', baseRevision: 4 })
    await savedNext({ contentMd: 'one two', expectedRevisionNo: 4 })
  })

  it('keeps the editor open after Ctrl+Enter, with the text, and saves it next', async () => {
    await edit()
    type(body(), 'one')
    const answer = holdSave()
    fireEvent.keyDown(body(), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalledTimes(1))
    type(body(), 'one two')
    await answer()
    expect(screen.queryByRole('button', { name: '편집' })).toBeNull()
    expect(body().value).toBe('one two')
    expect(stored()).toMatchObject({ markdown: 'one two', baseRevision: 4 })
    await savedNext({ contentMd: 'one two', expectedRevisionNo: 4 })
  })

  it('stays in this browser when the page went away before the answer', async () => {
    const view = mountPage()
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('textbox', { name: '문서 본문' })
    type(body(), 'one')
    const answer = holdSave()
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    type(body(), 'one two')
    view.unmount()
    await answer()
    expect(stored()).toMatchObject({ markdown: 'one two', baseRevision: 4 })
  })

  it('stays when an overwrite carries a hidden reference over to the other save', async () => {
    const old = '[restricted](penfii:restricted/old-token-123)'
    const fresh = '[restricted](penfii:restricted/new-token-456)'
    api.getDoc.mockResolvedValue(page({ contentMd: `ref ${old}\n`, hasUnversionedChanges: false }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict'))
    await edit()
    type(body(), `mine ${old}\n`)
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: `ref ${fresh}\n`, hasUnversionedChanges: false }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    const answer = holdSave()
    fireEvent.click(within(panel).getByRole('button', { name: /덮어/ }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /덮어/ }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalledTimes(2))
    type(body(), `mine ${old} more\n`)
    await answer()
    expect(body().value).toBe(`mine ${fresh} more\n`)
    await savedNext({ contentMd: `mine ${fresh} more\n`, expectedRevisionNo: 5 })
  })
})

/** A save that fails when the test says. */
function holdFailedSave() {
  let fail = () => undefined as void
  api.saveDoc.mockImplementationOnce(() => new Promise<DocPage>((_resolve, reject) => { fail = () => reject(new Error('down')) }))
  return () => act(async () => { fail() })
}

describe('what was sent is taken back while the save is on its way', () => {
  const boxes = [
    { box: 'body', of: body, old: 'start', sent: { contentMd: 'one' }, kept: { markdown: 'start' }, next: { contentMd: 'start' } },
    { box: 'title', of: title, old: '회의록', sent: { title: 'one' }, kept: { title: '회의록' }, next: { title: '회의록' } },
  ]

  /** Types, saves, and puts the old text back before the answer. */
  async function takeBack(row: (typeof boxes)[number], hold = holdSave) {
    type(row.of(), 'one')
    const answer = hold()
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await waitFor(() => expect(api.saveDoc).toHaveBeenLastCalledWith('p1', expect.objectContaining(row.sent)))
    type(row.of(), row.old)
    return answer
  }

  it.each(boxes)('$box: Esc asks, and the old text is still there and saved next after the answer', async (row) => {
    await edit()
    const answer = await takeBack(row)
    fireEvent.keyDown(body(), { key: 'Escape' })
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '계속 편집' }))
    await answer()
    expect(row.of().value).toBe(row.old)
    expect(stored()).toMatchObject({ ...row.kept, baseRevision: 4 })
    await savedNext({ ...row.next, expectedRevisionNo: 4 })
  })

  it.each(boxes)('$box: the page going away leaves the old text in this browser', async (row) => {
    const view = mountPage()
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('textbox', { name: '문서 본문' })
    const answer = await takeBack(row)
    view.unmount()
    await answer()
    expect(stored()).toMatchObject({ ...row.kept, baseRevision: 4 })
  })

  it.each(boxes)('$box: discarding on the way out brings nothing back when the answer comes (PFI-307)', async (row) => {
    const router = createMemoryRouter(
      [{ path: '/w/:workspaceId/docs', element: <DocPageView workspaceId="w" docId="p1" /> }, { path: '/elsewhere', element: <p>다른 곳</p> }],
      { initialEntries: ['/w/w/docs'] },
    )
    renderWithProviders(<RouterProvider router={router} />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('textbox', { name: '문서 본문' })
    const answer = await takeBack(row)
    void router.navigate('/elsewhere')
    fireEvent.click(await screen.findByRole('button', { name: '버리고 이동' }))
    await screen.findByText('다른 곳')
    await answer()
    expect(stored()).toBeNull()
  })

  it.each(boxes)('$box: after a failed save it is no change, and Esc leaves at once', async (row) => {
    await edit()
    const fail = await takeBack(row, holdFailedSave)
    await fail()
    await waitFor(() => expect(stored()).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '편집 종료' }))
    expect(await screen.findByRole('button', { name: '편집' })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('the title of a new Doc while it is being created', () => {
  it('takes no typing: it would go with the draft that the answer settles', async () => {
    api.createDoc.mockReturnValue(new Promise(() => undefined))
    renderWithProviders(<DraftDoc workspaceId="w" projectId={null} onCreated={() => undefined} onDiscard={() => undefined} />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    const input = await screen.findByLabelText<HTMLInputElement>('제목을 입력하세요 (필수)')
    type(input, '계획')
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '저장하고 만들기' }))
    await waitFor(() => expect(api.createDoc).toHaveBeenCalled())
    expect(input.readOnly).toBe(true)
  })
})

// PFI-266: full storage and a server that is away refuse a save; what was typed stays, on screen and in this browser.
describe('a Doc the server cannot save', () => {
  it.each([[507, 'storage_full'], [503, 'db_unavailable']])('keeps the text when the save answers %i', async (status, code) => {
    await edit()
    type(body(), 'start and more')
    api.saveDoc.mockRejectedValue(new ApiError(status, code, 'refused'))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalled())
    await screen.findByRole('alert')
    expect(body().value).toBe('start and more')
    expect(stored()).toMatchObject({ markdown: 'start and more' })
  })
})
