import { createQueryClient } from '../../data/queryClient'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { DocNode, DocPage, DocVersion } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getDocTree: vi.fn(), createDoc: vi.fn(), updateDoc: vi.fn(), moveDoc: vi.fn(), deleteDoc: vi.fn(), getDoc: vi.fn(),
  getDocComments: vi.fn(), createDocComment: vi.fn(), editDocComment: vi.fn(), deleteDocComment: vi.fn(),
  saveDoc: vi.fn(), restoreDocVersion: vi.fn(), createDocVersion: vi.fn(), getDocVersions: vi.fn(), getDocVersion: vi.fn(),
  getDocParticipants: vi.fn(), searchDirectory: vi.fn(), resolveReferences: vi.fn(), getDocTemplates: vi.fn(), getDocReferences: vi.fn(), me: vi.fn(),
  convertMarkdown: vi.fn(), referenceCandidates: vi.fn(), serverInfo: vi.fn(), getSpace: vi.fn(), previewMoveDoc: vi.fn(), recordDocView: vi.fn(), listPeople: vi.fn(),
  setDocVisibility: vi.fn(), createDocTemplate: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocTree } from './DocTree'
import { DocPageView } from './DocPageView'
import { MoveDocDialog } from './MoveDocDialog'
import { DraftDoc } from './DraftDoc'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { claimTab } from '../../app/tabDrafts'
import { holdAdoption } from '../../test/holdAdoption'

/** A tree row's actions are in its "더보기" menu. */
async function rowAction(title: string | RegExp, action: string) {
  fireEvent.click(await screen.findByRole('button', { name: typeof title === 'string' ? `더보기: ${title}` : new RegExp(`^더보기: .*${title.source}`) }))
  fireEvent.click(screen.getByRole('menuitem', { name: action }))
}
const node = (id: string, parentId: string | null, title = id): DocNode => ({
  id, parentId, title, position: 1, visibility: 'WORKSPACE', projectId: null, updatedAt: '2026-10-23T00:00:00Z',
  rights: { edit: true, manage: true },
})
const page = (over: Partial<DocPage> = {}): DocPage => ({
  id: 'p1', workspaceId: 'w', projectId: null, parentId: null, title: '회의록', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, position: 1,
  contentMd: '', revisionNo: 3, latestVersionNo: 2, hasUnversionedChanges: true, materializedAt: '', updatedAt: '', updatedBy: null, createdBy: 'u1',
  liveEditing: false, myRole: 'MANAGER', rights: { edit: true, manage: true }, ...over,
})
const version = (over: Partial<DocVersion> = {}): DocVersion => ({
  versionNo: 1, title: '첫 제목', sourceRevisionNo: 1, createdBy: 'u1', createdByName: 'Alice', createdAt: '2026-10-20T00:00:00Z', isCurrent: false,
  via: null, contentMd: 'old', ...over,
})

function mount(ui: ReactElement, path = '/w/w/docs') {
  return renderWithProviders(<>{ui}<NoticeHost /></>, { route: path, path: '/w/:workspaceId/docs' })
}

beforeEach(async () => {
  localStorage.setItem('penfii.locale', 'ko-KR')
  for (const key of Object.keys(localStorage)) if (key.startsWith('penfii.doc.editDraft.v2:')) localStorage.removeItem(key)
  sessionStorage.setItem('penfii.tab.id', 'me')
  await claimTab()
  for (const key of Object.keys(sessionStorage)) if (key.startsWith('penfii.docTree.expanded.')) sessionStorage.removeItem(key)
  for (const fn of Object.values(api)) fn.mockReset()
  api.getDocTree.mockResolvedValue([node('a', null, '루트'), node('b', 'a', '하위')])
  api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
  api.getDocParticipants.mockResolvedValue([])
  api.getDocTemplates.mockResolvedValue([])
  api.resolveReferences.mockResolvedValue([])
  api.referenceCandidates.mockResolvedValue({ tickets: [], docs: [] })
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.getDocReferences.mockResolvedValue({ items: [], nextCursor: null, count: 0 })
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.listPeople.mockResolvedValue([{ userId: 'u2', displayName: '박민호', email: 'm@x', role: 'MEMBER', state: 'ACTIVE', jobTitle: null, timeZone: null, statusEmoji: null }])
})
afterEach(() => { dismissNotice(); cleanup() })

describe('A page made inside a Project starts shared with that Project (M42)', () => {
  const projectSpace = { teams: [], projects: [{ id: 'p', name: 'Alpha', teamIds: [], participating: true }], channels: [], dms: [] }

  it('picks "프로젝트" for a new page in a Project\'s tree and sends that Project', async () => {
    api.getSpace.mockResolvedValue(projectSpace)
    api.getDocTree.mockResolvedValue([])
    api.createDoc.mockResolvedValue(page({ id: 'new' }))
    mount(<DocTree workspaceId="w" projectId="p" selectedId={null} onSelect={() => undefined} />)
    fireEvent.click(await screen.findByRole('button', { name: /새 문서/ }))
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByRole('radio', { name: '프로젝트' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('제목'), { target: { value: '계획' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '만들기' }))
    await waitFor(() => expect(api.createDoc).toHaveBeenCalledWith('w', expect.objectContaining({ title: '계획', visibility: 'PROJECT', scopeProjectId: 'p' })))
  })

  it('picks "프로젝트" for a subpage of a page shared with a Project, and keeps "작업공간 전체" for a workspace page', async () => {
    api.getSpace.mockResolvedValue(projectSpace)
    api.getDocTree.mockResolvedValue([{ ...node('a', null, '프로젝트 문서'), visibility: 'PROJECT', projectId: 'p' }, node('c', null, '전체 문서')])
    api.createDoc.mockResolvedValue(page({ id: 'new' }))
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />)
    await rowAction('프로젝트 문서', '하위 페이지 추가')
    let dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByRole('radio', { name: '프로젝트' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: '돌아가기' }))
    await rowAction('전체 문서', '하위 페이지 추가')
    dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByRole('radio', { name: '작업공간 전체' }) as HTMLInputElement).checked).toBe(true)
  })

  it('asks "누구와 공유할까요?" with "프로젝트" chosen when a draft in a Project is saved', async () => {
    api.getSpace.mockResolvedValue(projectSpace)
    api.getDocTree.mockResolvedValue([])
    mount(<DraftDoc workspaceId="w" projectId="p" onCreated={() => undefined} onDiscard={() => undefined} />)
    fireEvent.change(await screen.findByLabelText('제목을 입력하세요 (필수)'), { target: { value: '계획' } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const dialog = await screen.findByRole('dialog')
    expect((within(dialog).getByRole('radio', { name: '프로젝트' }) as HTMLInputElement).checked).toBe(true)
  })
})

describe('Doc tree', () => {
  it('moves a project-shared page to another project shared with that project, and says where it went (PR-23)', async () => {
    const shared = { ...node('a', null, '설계'), visibility: 'PROJECT' as const, projectId: 'q' }
    api.getDocTree.mockResolvedValue([shared])
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'q', name: '사내 메신저', teamIds: [] }, { id: 'p', name: '운영 도구', teamIds: [] }], channels: [], dms: [] })
    api.previewMoveDoc.mockResolvedValue({ ok: true, plan: { pages: 1, fromProjectId: 'q', toProjectId: 'p', changesProject: true, newParentId: null } })
    api.moveDoc.mockResolvedValue(null)
    api.getDoc.mockResolvedValue(page({ id: 'a', projectId: 'p', visibility: 'PROJECT', scopeProjectId: 'q' }))
    api.setDocVisibility.mockResolvedValue(page({ id: 'a' }))
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />)
    await rowAction(/설계/, '이동')
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('프로젝트'), { target: { value: 'p' } })
    const rescope = (await within(dialog).findByRole('checkbox', { name: '공개 범위를 “운영 도구”(으)로 바꾸기' })) as HTMLInputElement
    expect(rescope.checked).toBe(true)
    // Unticked, the dialog says who will not see it.
    fireEvent.click(rescope)
    expect(within(dialog).getByText('“운영 도구” 구성원은 이 문서를 볼 수 없고, 지금처럼 “사내 메신저” 구성원만 봅니다.')).toBeTruthy()
    fireEvent.click(rescope)
    fireEvent.click(within(dialog).getByRole('button', { name: '이동' }))
    await waitFor(() => expect(api.setDocVisibility).toHaveBeenCalledWith('a', 'PROJECT', { scopeProjectId: 'p', scopeTeamId: null }, { visibility: 'PROJECT', scopeProjectId: 'q', scopeTeamId: null }))
    expect(api.moveDoc).toHaveBeenCalledWith('a', expect.objectContaining({ projectId: 'p' }))
    expect(await screen.findByText('문서를 옮겼습니다')).toBeTruthy()
    expect(screen.getByRole('button', { name: '새 위치에서 열기' })).toBeTruthy()
    act(() => dismissNotice())
  })

  it('after a move changes only the sharing that is still the old Project\'s, keeps the Team, and counts what it could not change (PFI-256)', async () => {
    const shared = (id: string, parentId: string | null) => ({ ...node(id, parentId, id === 'a' ? '설계' : id), visibility: 'PROJECT' as const, projectId: 'q' })
    api.getDocTree.mockResolvedValue([shared('a', null), shared('closed', 'a'), shared('elsewhere', 'a'), shared('refused', 'a')])
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'q', name: '사내 메신저', teamIds: [] }, { id: 'p', name: '운영 도구', teamIds: [] }], channels: [], dms: [] })
    api.previewMoveDoc.mockResolvedValue({ ok: true, plan: { pages: 4, fromProjectId: 'q', toProjectId: 'p', changesProject: true, newParentId: null } })
    api.moveDoc.mockResolvedValue(null)
    const sharing: Record<string, Partial<DocPage>> = {
      a: { visibility: 'PROJECT', scopeProjectId: 'q', scopeTeamId: 't' },
      closed: { visibility: 'RESTRICTED', scopeProjectId: null },
      elsewhere: { visibility: 'PROJECT', scopeProjectId: 'r' },
      refused: { visibility: 'PROJECT', scopeProjectId: 'q' },
    }
    api.getDoc.mockImplementation((id: string) => Promise.resolve(page({ id, ...sharing[id] })))
    api.setDocVisibility.mockImplementation((id: string) => (id === 'refused' ? Promise.reject(new ApiError(409, 'version_conflict', 'changed')) : Promise.resolve(page({ id }))))
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />)
    await rowAction(/설계/, '이동')
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('프로젝트'), { target: { value: 'p' } })
    await within(dialog).findByRole('checkbox', { name: '공개 범위를 “운영 도구”(으)로 바꾸기' })
    fireEvent.click(within(dialog).getByRole('button', { name: '이동' }))
    expect(await screen.findByText('문서를 옮겼습니다. 문서 1개의 공개 범위는 바꾸지 못했습니다.')).toBeTruthy()
    expect(api.setDocVisibility.mock.calls.map(([id, , scope]) => [id, scope])).toEqual([
      ['a', { scopeProjectId: 'p', scopeTeamId: 't' }],
      ['refused', { scopeProjectId: 'p', scopeTeamId: null }],
    ])
    act(() => dismissNotice())
  })

  it.each([
    ['is no longer shared with a Project', () => Promise.resolve(page({ id: 'a', visibility: 'RESTRICTED', scopeProjectId: null })), '문서를 옮겼습니다'],
    ['cannot be read', () => Promise.reject(new ApiError(503, 'unavailable', 'later')), '문서를 옮겼습니다. 문서 2개의 공개 범위는 바꾸지 못했습니다.'],
  ])('re-shares nothing after a move of a page of no Project that %s (PFI-256)', async (_case, moved, told) => {
    const shared = (id: string, parentId: string | null) => ({ ...node(id, parentId, id === 'a' ? '설계' : id), visibility: 'PROJECT' as const, projectId: null })
    api.getDocTree.mockResolvedValue([shared('a', null), shared('elsewhere', 'a')])
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: '운영 도구', teamIds: [] }], channels: [], dms: [] })
    api.previewMoveDoc.mockResolvedValue({ ok: true, plan: { pages: 2, fromProjectId: null, toProjectId: 'p', changesProject: true, newParentId: null } })
    api.moveDoc.mockResolvedValue(null)
    api.getDoc.mockImplementation((id: string) => (id === 'a' ? moved() : Promise.resolve(page({ id, visibility: 'PROJECT', scopeProjectId: 'r' }))))
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />)
    await rowAction(/설계/, '이동')
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('프로젝트'), { target: { value: 'p' } })
    await within(dialog).findByRole('checkbox', { name: '공개 범위를 “운영 도구”(으)로 바꾸기' })
    fireEvent.click(within(dialog).getByRole('button', { name: '이동' }))
    expect(await screen.findByText(told)).toBeTruthy()
    expect(api.setDocVisibility).not.toHaveBeenCalled()
    act(() => dismissNotice())
  })

  // PFI-155 x PFI-085: a Project heading that read as an id and then as a name changed its height (names wrap) under a pointer
  // that was already on a row, so a drag began on another row.
  it('keeps the Docs section loading until the Projects’ names are known, so no heading ever shows an id', async () => {
    let answer: (space: unknown) => void = () => undefined
    api.getSpace.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    api.getDocTree.mockResolvedValue([{ ...node('a', null, '설계'), visibility: 'PROJECT' as const, projectId: 'q' }])
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} sidebar={{ fold: 'docs', title: 'Docs', homeCurrent: false }} />)
    await waitFor(() => expect(api.getDocTree).toHaveBeenCalled())
    await waitFor(() => expect(api.getSpace).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(screen.queryByRole('link', { name: /설계/ })).toBeNull()
    expect(screen.queryByText('q')).toBeNull()
    await act(async () => { answer({ teams: [], projects: [{ id: 'q', name: '사내 메신저', teamIds: [] }], channels: [], dms: [] }) })
    expect(await screen.findByRole('button', { name: /사내 메신저/ })).toBeTruthy()
    expect(screen.getByRole('link', { name: /설계/ })).toBeTruthy()
  })

  it('shows pages nested under their parents and opens the path to the selected page', async () => {
    mount(<DocTree workspaceId="w" selectedId="b" onSelect={() => undefined} />)
    expect(await screen.findByRole('link', { name: /하위/ })).toBeTruthy()
    expect(screen.getByRole('link', { name: /루트/ })).toBeTruthy()
  })

  // A11-16 (axe aria-required-children): the tree is the disclosure pattern for navigation, not role=tree. Nested lists, each
  // row a link, a parent's expand button with aria-expanded and aria-controls, the row's actions as ordinary buttons beside it.
  describe('as a disclosure list', () => {
    it('is a labelled navigation of nested lists with no tree roles, each page a link to it', async () => {
      mount(<DocTree workspaceId="w" selectedId="b" onSelect={() => undefined} />)
      const child = await screen.findByRole('link', { name: /하위/ })
      const root = screen.getByRole('link', { name: /루트/ })
      expect(screen.queryByRole('tree')).toBeNull()
      expect(document.querySelector('[role="tree"], [role="treeitem"]')).toBeNull()
      expect(root.getAttribute('href')).toBe('/w/w/docs?doc=a')
      expect(child.getAttribute('href')).toBe('/w/w/docs?doc=b')
      // The child's list sits inside its parent's list item; the page being looked at is the current one.
      const nested = child.closest('ul')!
      expect(nested.parentElement!.tagName).toBe('LI')
      expect(nested.closest('li')!.contains(root)).toBe(true)
      expect(child.getAttribute('aria-current')).toBe('page')
      expect(root.getAttribute('aria-current')).toBeNull()
      // Named apart from the Doc path (also a navigation called Docs): two landmarks of one name are told apart by nothing.
      expect(screen.getByRole('navigation', { name: '문서 목록' }).contains(root)).toBe(true)
    })

    it('opens a page with a plain click or Enter, and leaves a click with a modifier to the browser', async () => {
      const onSelect = vi.fn()
      mount(<DocTree workspaceId="w" selectedId="b" onSelect={onSelect} />)
      const root = await screen.findByRole('link', { name: /루트/ })
      fireEvent.click(root)
      expect(onSelect).toHaveBeenCalledWith('a')
      onSelect.mockClear()
      fireEvent.click(root, { ctrlKey: true })
      expect(onSelect).not.toHaveBeenCalled()
    })

    it('has a parent\'s expand button say whether the list under it is open, and which list it controls', async () => {
      mount(<DocTree workspaceId="w" selectedId="b" onSelect={() => undefined} />)
      const child = await screen.findByRole('link', { name: /하위/ })
      const list = child.closest('ul')!
      const toggle = screen.getAllByRole('button', { name: /접기|Collapse/ })[0]!
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(toggle.getAttribute('aria-controls')).toBe(list.id)
      expect(list.id).not.toBe('')
      fireEvent.click(toggle)
      expect(screen.queryByRole('link', { name: /하위/ })).toBeNull()
      const closed = screen.getAllByRole('button', { name: /펼치기|Expand/ })[0]!
      expect(closed.getAttribute('aria-expanded')).toBe('false')
    })
  })

  it('asks for a title before creating a page, never creates one without it, then selects it', async () => {
    api.createDoc.mockResolvedValue(page({ id: 'new' }))
    // A second top-level page, so the move below goes somewhere new (a move to the page's own place sends nothing).
    api.getDocTree.mockResolvedValue([node('a', null, '루트'), node('b', 'a', '하위'), node('c', null, '다른 루트')])
    const selected: Array<string | null> = []
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={(id) => selected.push(id)} />)
    fireEvent.click(await screen.findByRole('button', { name: /새 문서/ }))
    const create = await screen.findByRole('button', { name: '만들기' })
    expect((create as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: '   ' } })
    expect((create as HTMLButtonElement).disabled).toBe(true)
    expect(api.createDoc).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('제목'), { target: { value: ' 주간 회의 ' } })
    fireEvent.click(create)
    await waitFor(() => expect(selected).toEqual(['new']))
    expect(api.createDoc).toHaveBeenCalledWith('w', expect.objectContaining({ title: '주간 회의', visibility: 'WORKSPACE' }))

    api.moveDoc.mockRejectedValue(new ApiError(422, 'doc_cycle', 'cycle'))
    api.previewMoveDoc.mockResolvedValue({ ok: true, plan: { pages: 1, fromProjectId: null, toProjectId: null, changesProject: false, newParentId: null } })
    await rowAction('루트', '이동')
    // The dialog shows the server's preview; the server's refusal of the move itself is still shown.
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('위치'), { target: { value: 'c' } })
    await waitFor(() => expect(api.previewMoveDoc).toHaveBeenLastCalledWith('a', { parentId: 'c', projectId: null }))
    await screen.findByText('이 문서 1개가 이동합니다.')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '이동' }))
    await waitFor(() => expect(api.moveDoc).toHaveBeenCalledWith('a', expect.objectContaining({ parentId: 'c' })))
    expect(await screen.findByText('페이지를 자기 자신이나 하위 페이지 아래로 옮길 수 없습니다.')).toBeTruthy()
  })

  it('asks before deleting, says what goes with the page, and deletes only after checking', async () => {
    api.deleteDoc.mockResolvedValue(undefined)
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />)
    await rowAction('루트', '휴지통으로 보내기')
    expect(await screen.findByText('“루트”와(과) 하위 문서 1개를 휴지통으로 옮깁니다.')).toBeTruthy()
    expect(screen.getByText('휴지통에서 복원하거나 영구 삭제할 수 있습니다. 자동으로 지워지지 않습니다.')).toBeTruthy()
    expect(api.deleteDoc).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '휴지통으로 이동' }))
    await waitFor(() => expect(api.deleteDoc).toHaveBeenCalledWith('a'))
  })
})

describe('Doc tree actions follow the rights of each page', () => {
  it('offers move to an editor, delete to a manager, and nothing to a reader', async () => {
    api.getDocTree.mockResolvedValue([
      { ...node('a', null, '관리'), rights: { edit: true, manage: true } },
      { ...node('b', null, '편집'), rights: { edit: true, manage: false } },
      { ...node('c', null, '읽기'), rights: { edit: false, manage: false } },
    ])
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />)
    await screen.findByRole('link', { name: /관리/ })
    const actions = (title: string) => {
      const more = screen.queryByRole('button', { name: `더보기: ${title}` })
      if (!more) return []
      fireEvent.click(more)
      const names = screen.getAllByRole('menuitem').map((item) => item.textContent)
      fireEvent.click(more)
      return names
    }
    expect(actions('관리')).toEqual(['하위 페이지 추가', '이동', '휴지통으로 보내기'])
    expect(actions('편집')).toEqual(['하위 페이지 추가', '이동'])
    expect(actions('읽기'), 'a reader has no button at all').toEqual([])
    // A reader cannot start a rename or a delete from the keyboard either.
    const reader = screen.getByRole('link', { name: /읽기/ })
    fireEvent.focus(reader)
    fireEvent.keyDown(reader, { key: 'F2' })
    expect(screen.queryByLabelText('이름 바꾸기')).toBeNull()
    fireEvent.keyDown(reader, { key: 'Delete' })
    expect(screen.queryByText(/“읽기”/)).toBeNull()
  })
})

describe('Doc tree and a new page', () => {
  it('says so when the open page is hidden by the search, keeps the search, and clears it only when asked', async () => {
    mount(<DocTree workspaceId="w" selectedId="b" onSelect={() => undefined} />)
    const search = (await screen.findByLabelText('제목 검색')) as HTMLInputElement
    fireEvent.change(search, { target: { value: '루트' } })
    expect(await screen.findByText(/“하위”이\(가\) 열려 있지만 현재 검색 때문에/)).toBeTruthy()
    expect(search.value).toBe('루트')
    expect(screen.queryByRole('link', { name: /하위/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '목록에서 보기' }))
    expect(search.value).toBe('')
    expect(await screen.findByRole('link', { name: /하위/ })).toBeTruthy()
    expect(screen.queryByText(/열려 있지만/)).toBeNull()
  })

  it('puts a page created from a draft into the list before it opens', async () => {
    localStorage.removeItem('penfii.newDocDraft')
    let tree = [node('a', null, '루트')]
    api.getDocTree.mockImplementation(() => Promise.resolve(tree))
    api.createDoc.mockImplementation(() => {
      tree = [...tree, node('n', null, '새 문서')]
      return Promise.resolve(page({ id: 'n', title: '새 문서', revisionNo: 1 }))
    })
    const created: string[] = []
    mount(<><DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} /><DraftDoc workspaceId="w" onCreated={(id) => created.push(id)} onDiscard={() => undefined} /></>)
    await screen.findByRole('link', { name: /루트/ })
    expect(screen.queryByRole('link', { name: /새 문서/ })).toBeNull()
    fireEvent.change(await screen.findByLabelText('제목을 입력하세요 (필수)'), { target: { value: '새 문서' } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    fireEvent.click(await screen.findByRole('button', { name: /^(만들기|저장하고 만들기)$/ }))
    await waitFor(() => expect(created).toEqual(['n']))
    expect(await screen.findByRole('link', { name: /새 문서/ })).toBeTruthy()
  })

  it('preserves the original legacy draft on conversion failure and upgrades it on retry', async () => {
    const key = 'penfii.doc.newDraft.v1:u1:w:me'
    const content = { schema: 'penfii.doc', version: 1, blocks: [{ type: 'paragraph', content: [{ text: 'old **text**' }] }] }
    const raw = JSON.stringify({ title: 'Legacy', content, context: { projectId: null, parentId: null } })
    localStorage.setItem(key, raw)
    api.convertMarkdown.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ markdown: 'old **text**', losses: [] })
    mount(<DraftDoc workspaceId="w" onCreated={() => undefined} onDiscard={() => undefined} />)
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })).readOnly).toBe(true)
    const retry = await screen.findByRole('button', { name: '다시 저장' })
    expect(localStorage.getItem(key)).toBe(raw)
    fireEvent.click(retry)
    await waitFor(() => expect(JSON.parse(localStorage.getItem(key) ?? '{}')).toMatchObject({ v: 2, title: 'Legacy', markdown: 'old **text**' }))
    expect(api.convertMarkdown).toHaveBeenCalledWith('doc_v1', content, 'document')
    localStorage.removeItem(key)
  })

  it('makes the page with its text in one request, and a retry after a failure sends the same key and makes no other page', async () => {
    localStorage.removeItem('penfii.newDocDraft')
    api.getDocTree.mockResolvedValue([])
    api.saveDoc.mockClear()
    api.createDoc.mockReset()
    api.createDoc.mockRejectedValueOnce(new ApiError(0, 'network', 'offline')).mockResolvedValueOnce(page({ id: 'n', title: '회의록', revisionNo: 1 }))
    const created: string[] = []
    mount(<DraftDoc workspaceId="w" onCreated={(id) => created.push(id)} onDiscard={() => undefined} />)
    fireEvent.change(await screen.findByLabelText('제목을 입력하세요 (필수)'), { target: { value: '회의록' } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    fireEvent.click(await screen.findByRole('button', { name: /^(만들기|저장하고 만들기)$/ }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(created).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: /^(만들기|저장하고 만들기)$/ }))
    await waitFor(() => expect(created).toEqual(['n']))
    expect(api.createDoc).toHaveBeenCalledTimes(2)
    const [first, second] = api.createDoc.mock.calls
    expect(second[1]).toEqual(first[1])
    expect(typeof first[2]).toBe('string')
    expect(second[2]).toBe(first[2])
    expect(api.saveDoc).not.toHaveBeenCalled()
  })

  async function saveOnce(title: string) {
    fireEvent.change(await screen.findByLabelText('제목을 입력하세요 (필수)'), { target: { value: title } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    fireEvent.click(await screen.findByRole('button', { name: /^(만들기|저장하고 만들기)$/ }))
  }

  it('"+ 새 문서": sharing with a Project proposes it as the place, changeably, and the page is made there', async () => {
    localStorage.clear(); localStorage.setItem('penfii.locale', 'ko-KR')
    api.getDocTree.mockResolvedValue([])
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Alpha', teamIds: [], participating: true }, { id: 'q', name: 'Beta', teamIds: [], participating: true }], channels: [], dms: [] })
    api.createDoc.mockReset().mockResolvedValue(page({ id: 'n', revisionNo: 1 }))
    const created: string[] = []
    mount(<DraftDoc workspaceId="w" onCreated={(id) => created.push(id)} onDiscard={() => undefined} />)
    fireEvent.change(await screen.findByLabelText('제목을 입력하세요 (필수)'), { target: { value: '회의록' } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const dialog = await screen.findByRole('dialog')
    const place = within(dialog).getByRole<HTMLSelectElement>('combobox', { name: '위치' })
    expect(place.value).toBe('')
    fireEvent.click(within(dialog).getByRole('radio', { name: '프로젝트' }))
    await waitFor(() => expect(place.value).toBe('p'))
    expect(within(dialog).getByRole('status').textContent).toContain('위치도 같은 프로젝트로 제안')
    fireEvent.click(within(dialog).getByRole('button', { name: /^(만들기|저장하고 만들기)$/ }))
    await waitFor(() => expect(created).toEqual(['n']))
    expect(api.createDoc.mock.calls[0][1]).toEqual(expect.objectContaining({ projectId: 'p', visibility: 'PROJECT', scopeProjectId: 'p' }))
  })

  it('"+ 새 문서": a place changed after a lost answer offers the earlier page, and never makes a second page or moves it', async () => {
    localStorage.clear(); localStorage.setItem('penfii.locale', 'ko-KR')
    api.getDocTree.mockResolvedValue([])
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Alpha', teamIds: [], participating: true }], channels: [], dms: [] })
    api.saveDoc.mockReset()
    api.createDoc.mockReset().mockRejectedValueOnce(new ApiError(0, 'network', 'offline'))
      .mockResolvedValue({ ...page({ id: 'n', title: '회의록', revisionNo: 1 }), createdRevisionNo: 1 })
    const created: string[] = []
    mount(<DraftDoc workspaceId="w" onCreated={(id) => created.push(id)} onDiscard={() => undefined} />)
    await saveOnce('회의록')
    expect(await screen.findByRole('alert')).toBeTruthy()
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByRole('combobox', { name: '위치' }), { target: { value: 'p' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^(만들기|저장하고 만들기)$/ }))
    // The earlier request is answered first (same key, no place); the changed place is not applied to that page.
    await waitFor(() => expect(within(dialog).getByRole('button', { name: '별도 페이지 만들기' })).toBeTruthy())
    expect(api.createDoc).toHaveBeenCalledTimes(2)
    expect(api.createDoc.mock.calls[1][1].projectId).toBeNull()
    expect(api.createDoc.mock.calls[1][2]).toBe(api.createDoc.mock.calls[0][2])
    expect(api.saveDoc).not.toHaveBeenCalled()
    expect(created).toEqual([])
  })

  it('keeps the key across a reload, and a changed draft first settles the earlier save instead of making a second page', async () => {
    localStorage.clear(); localStorage.setItem('penfii.locale', 'ko-KR')
    api.getDocTree.mockResolvedValue([])
    api.saveDoc.mockReset().mockResolvedValue(page({ id: 'n', revisionNo: 2 }))
    api.createDoc.mockReset()
    api.createDoc.mockRejectedValueOnce(new ApiError(0, 'network', 'offline'))
      .mockResolvedValue({ ...page({ id: 'n', title: '회의록', revisionNo: 1 }), createdRevisionNo: 1 })
    const created: string[] = []
    const first = mount(<DraftDoc workspaceId="w" onCreated={(id) => created.push(id)} onDiscard={() => undefined} />)
    await saveOnce('회의록')
    expect(await screen.findByRole('alert')).toBeTruthy()
    first.unmount()
    // After a reload the draft and the key are read back: the title is changed, so the earlier request is sent again first.
    mount(<DraftDoc workspaceId="w" onCreated={(id) => created.push(id)} onDiscard={() => undefined} />)
    await saveOnce('회의록 2')
    await waitFor(() => expect(created).toEqual(['n']))
    const keys = api.createDoc.mock.calls.map((call) => call[2])
    expect(new Set(keys).size).toBe(1)
    expect(api.createDoc.mock.calls[1][1].title).toBe('회의록')
    expect(api.saveDoc).toHaveBeenCalledWith('n', expect.objectContaining({ expectedRevisionNo: 1, title: '회의록 2' }))
  })

  it('does not write over a page someone saved after the lost answer: the draft stays and the earlier page can be opened', async () => {
    localStorage.clear(); localStorage.setItem('penfii.locale', 'ko-KR')
    api.getDocTree.mockResolvedValue([])
    api.saveDoc.mockReset()
    api.createDoc.mockReset()
    api.createDoc.mockRejectedValueOnce(new ApiError(0, 'network', 'offline'))
      .mockResolvedValue({ ...page({ id: 'n', title: '회의록', revisionNo: 4 }), createdRevisionNo: 1 })
    const created: string[] = []
    mount(<DraftDoc workspaceId="w" onCreated={(id) => created.push(id)} onDiscard={() => undefined} />)
    await saveOnce('회의록')
    await screen.findByRole('alert')
    fireEvent.change(screen.getByLabelText('제목을 입력하세요 (필수)'), { target: { value: '회의록 2' } })
    fireEvent.click(screen.getByRole('button', { name: /^(만들기|저장하고 만들기)$/ }))
    await screen.findByRole('button', { name: '이전 페이지 열기' })
    expect(api.saveDoc).not.toHaveBeenCalled()
    expect(created).toEqual([])
    expect((screen.getByLabelText('제목을 입력하세요 (필수)') as HTMLInputElement).value).toBe('회의록 2')
  })

  it('keeps the original creation key when saving the changed draft fails', async () => {
    api.getDocTree.mockResolvedValue([])
    api.createDoc.mockReset()
    api.createDoc.mockRejectedValueOnce(new ApiError(0, 'network', 'offline'))
      .mockResolvedValue({ ...page({ id: 'n', title: '회의록', revisionNo: 1 }), createdRevisionNo: 1 })
    api.saveDoc.mockReset().mockRejectedValueOnce(new ApiError(503, 'unavailable', 'offline'))
      .mockResolvedValueOnce(page({ id: 'n', revisionNo: 2 }))
    const created: string[] = []
    mount(<DraftDoc workspaceId="w" onCreated={(id) => created.push(id)} onDiscard={() => undefined} />)
    await saveOnce('회의록')
    await screen.findByRole('alert')
    fireEvent.change(screen.getByLabelText('제목을 입력하세요 (필수)'), { target: { value: '회의록 2' } })
    const create = screen.getByRole('button', { name: '저장하고 만들기' })
    fireEvent.click(create)
    await screen.findByRole('alert')
    fireEvent.click(create)
    await waitFor(() => expect(created).toEqual(['n']))
    expect(api.createDoc.mock.calls.map(([, body]) => body.title)).toEqual(['회의록', '회의록', '회의록'])
    expect(new Set(api.createDoc.mock.calls.map(([, , key]) => key)).size).toBe(1)
    expect(api.saveDoc).toHaveBeenCalledTimes(2)
  })
})

describe('Doc page', () => {
  it('shows the unavailable state for a page that is deleted or not allowed, without a title', async () => {
    api.getDoc.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    expect(await screen.findByText('열 수 없는 페이지')).toBeTruthy()
    expect(screen.queryByTestId('editor')).toBeNull()
  })

  it('SI-04/M53: access taken away while editing shows only my own text, read-only with 복사, and says it is kept', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '원래 본문' }))
    const { client } = mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: '원래 본문\n내가 쓴 문단' } })
    await waitFor(() => expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:me')).toContain('내가 쓴 문단'))
    client.setQueryData(['doc-tree', 'w', 'all'], [])
    api.getDoc.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['doc', 'p1'] })
    })
    expect(await screen.findByRole('heading', { name: '열 수 없는 페이지' })).toBeTruthy()
    const mine = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 본문' })
    expect(mine.readOnly).toBe(true)
    expect(mine.value).toBe('원래 본문\n내가 쓴 문단')
    expect(screen.getByText(/이 브라우저에 남아 있어/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '내가 쓴 본문 복사' })).toBeTruthy()
    expect(screen.queryByTestId('editor')).toBeNull()
    // Nothing of the page beyond my own words: its saved title is not shown.
    expect(screen.queryByText('회의록')).toBeNull()
    expect(client.getQueryState(['doc-tree', 'w', 'all'])?.isInvalidated).toBe(true)
  })

  it('reads first: Edit, Create Version and History, the rendered page with no editor, and no Save or Cancel', async () => {
    api.getDoc.mockResolvedValue(page())
    mount(<DocPageView workspaceId="w" docId="p1" />)
    expect(await screen.findByRole('button', { name: '편집' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '버전 만들기' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '기록' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '저장' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: '문서 본문' })).toBeNull()
    expect(screen.getByText(/최신 버전 2/)).toBeTruthy()
  })

  it('lists the headings of the saved Markdown in the outline and scrolls to the one chosen', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '# 개요\n\n본문\n\n## 세부 사항\n\n```\n# not a heading\n```\n' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const outline = (await screen.findByRole('heading', { name: '목차' })).closest('section')!
    const items = Array.from(outline.querySelectorAll('button')).map((b) => b.textContent)
    expect(items).toEqual(['개요', '세부 사항'])
    await waitFor(() => expect(document.querySelector('.doc-content h2')).not.toBeNull())
    const target = document.querySelector<HTMLElement>('.doc-content h2')!
    const scroll = vi.fn()
    target.scrollIntoView = scroll
    fireEvent.click(within(outline).getByRole('button', { name: '세부 사항' }))
    expect(scroll).toHaveBeenCalled()
  })

  it('lands a heading chosen in the outline or by a link below the sticky page bar, not under it', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '# 개요\n\n[세부로](#세부-사항)\n\n## 세부 사항\n\n끝\n' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const link = await screen.findByRole('link', { name: '세부로' })
    // jsdom has no stylesheet or layout: the bar is made sticky and 60 px tall here, as knowledge.css and the browser do.
    const bar = document.querySelector<HTMLElement>('.doc-topbar')!
    bar.style.position = 'sticky'
    bar.getBoundingClientRect = () => ({ height: 60 }) as DOMRect
    const target = document.getElementById('doc-p1-세부-사항')!
    const scroll = vi.fn()
    target.scrollIntoView = scroll
    const outline = (await screen.findByRole('heading', { name: '목차' })).closest('section')!
    fireEvent.click(within(outline).getByRole('button', { name: '세부 사항' }))
    expect(scroll).toHaveBeenCalledTimes(1)
    expect(target.style.scrollMarginTop).toBe('72px')
    target.style.scrollMarginTop = ''
    fireEvent.click(link)
    expect(scroll).toHaveBeenCalledTimes(2)
    expect(target.style.scrollMarginTop).toBe('72px')
  })

  it('follows a heading link written in the page to the prefixed heading id', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '# 개요\n\n[세부로](#세부-사항)\n\n## 세부 사항\n\n끝\n' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const link = await screen.findByRole('link', { name: '세부로' })
    const target = document.getElementById('doc-p1-세부-사항')!
    expect(target).not.toBeNull()
    const scroll = vi.fn()
    target.scrollIntoView = scroll
    // The link is written by its percent-encoded or plain form; both reach the heading.
    expect(fireEvent.click(link)).toBe(false)
    expect(scroll).toHaveBeenCalled()
  })

  it('leaves a heading link that names no heading of the page to the browser', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '[없음](#nowhere)\n' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const link = await screen.findByRole('link', { name: '없음' })
    expect(link.getAttribute('href')).toBe('#nowhere')
    expect(fireEvent.click(link)).toBe(true)
  })

  it('opens at the heading the address names (?doc=<id>#slug)', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '# 개요\n\n## 세부 사항\n\n끝\n' }))
    mount(<DocPageView workspaceId="w" docId="p1" />, `/w/w/docs?doc=p1#${encodeURIComponent('세부-사항')}`)
    await waitFor(() => expect(document.getElementById('doc-p1-세부-사항')).not.toBeNull())
    await waitFor(() => expect(document.head.querySelector('style[data-reveal]')?.textContent).toContain('doc-p1-세부-사항'))
  })

  it('does not put the keyboard in the comment box when a page opens (a long page stays at its top)', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '# 개요\n\n본문\n' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const box = await screen.findByRole('textbox', { name: /댓글을 입력하세요/ })
    await waitFor(() => expect(document.querySelector('.doc-content h1')).not.toBeNull())
    expect(document.activeElement).not.toBe(box)
  })

  it('marks the file a link pointed at (data-file-id) and does nothing for a file the text no longer has', async () => {
    const id = '10000000-0000-4000-8000-0000000000f1'
    api.getDoc.mockResolvedValue(page({ contentMd: `![shot](penfii:file/${id})\n` }))
    api.resolveReferences.mockResolvedValue([{ kind: 'FILE', id, available: true, filename: 'shot.png', mime: 'image/png', byteSize: 10 }])
    mount(<DocPageView workspaceId="w" docId="p1" target={{ file: id, comment: null }} />)
    await waitFor(() => expect(document.querySelector(`.doc-content [data-file-id="${id}"]`)).not.toBeNull())
    await waitFor(() => expect(document.head.querySelector('style[data-reveal]')?.textContent).toContain(id))
  })

  it('folds the info panel for this person only, keeps it after reload, and sends nothing for it', async () => {
    api.getDoc.mockResolvedValue(page())
    const first = mount(<DocPageView workspaceId="w" docId="p1" />)
    expect(await screen.findByRole('complementary', { name: '문서 정보' })).toBeTruthy()
    const calls = api.getDoc.mock.calls.length + api.saveDoc.mock.calls.length + api.updateDoc.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: '정보 패널 접기' }))
    expect(screen.queryByRole('complementary', { name: '문서 정보' })).toBeNull()
    expect(api.getDoc.mock.calls.length + api.saveDoc.mock.calls.length + api.updateDoc.mock.calls.length).toBe(calls)
    expect(Object.keys(localStorage).some((key) => key.startsWith('penfii.doc.aside.v1:'))).toBe(true)
    first.unmount()
    mount(<DocPageView workspaceId="w" docId="p1" />)
    await screen.findByRole('button', { name: '정보 패널 열기' })
    expect(screen.queryByRole('complementary', { name: '문서 정보' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '정보 패널 열기' }))
    expect(await screen.findByRole('complementary', { name: '문서 정보' })).toBeTruthy()
    localStorage.clear()
    localStorage.setItem('penfii.locale', 'ko-KR')
  })

  it('edits as a draft: Save and Cancel replace Edit, and nothing is sent while editing', async () => {
    api.getDoc.mockResolvedValue(page())
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    expect(await screen.findByRole('button', { name: '저장' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '편집 종료' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '편집' })).toBeNull()
    expect(screen.queryByRole('button', { name: '버전 만들기' })).toBeNull()
    expect(await screen.findByRole('textbox', { name: '문서 본문' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('문서 제목'), { target: { value: '새 제목' } })
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    expect(api.saveDoc).not.toHaveBeenCalled()
    expect(api.updateDoc).not.toHaveBeenCalled()
    expect(api.createDocVersion).not.toHaveBeenCalled()
  })

  it('Save sends the draft with the revision it started from, creates no Version, and keeps the writer in the text (M39)', async () => {
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockResolvedValueOnce(page({ title: '새 제목', revisionNo: 4 })).mockResolvedValueOnce(page({ title: '새 제목', revisionNo: 5, contentMd: 'more' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByLabelText('문서 제목'), { target: { value: '  새 제목 ' } })
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
    body.focus()
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalledWith('p1', { expectedRevisionNo: 3, title: '새 제목', contentMd: '' }))
    expect(api.createDocVersion).not.toHaveBeenCalled()
    // Still writing: the same text box, with the focus, and nothing unsaved.
    await waitFor(() => expect(document.getElementById('doc-edit-status')?.textContent).toMatch(/^저장됨 · /))
    expect(screen.queryByText('저장했습니다')).toBeNull() // the status says it; no second live message
    expect(screen.getByRole('textbox', { name: '문서 본문' })).toBe(body)
    expect(document.activeElement).toBe(body)
    expect(screen.queryByRole('button', { name: '편집' })).toBeNull()
    // The next save starts from the revision the first one made; Ctrl+Enter saves and finishes.
    fireEvent.change(body, { target: { value: 'more' } })
    fireEvent.keyDown(body, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(api.saveDoc).toHaveBeenLastCalledWith('p1', { expectedRevisionNo: 4, title: '새 제목', contentMd: 'more' }))
    expect(await screen.findByRole('button', { name: '편집' })).toBeTruthy()
  })

  it('tells the reader about changes left unsaved in this browser, never puts them back silently, and can drop them (CC-14)', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: 'saved text', revisionNo: 3 }))
    const key = 'penfii.doc.editDraft.v2:u1:p1'
    const kept = { v: 2, markdown: 'saved text\n\nunsaved words', title: '회의록', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt: Date.parse('2026-10-23T05:00:00Z') }
    localStorage.setItem(key, JSON.stringify(kept))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const banner = (await screen.findByText(/저장하지 않은 편집이 남아 있습니다/)).closest('.doc-banner') as HTMLElement
    expect(banner.textContent).not.toMatch(/다른 사람이/)
    fireEvent.click(within(banner).getByRole('button', { name: '이어서 편집' }))
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
    expect(body.value).toBe('saved text\n\nunsaved words')
    expect(await screen.findByText(/저장하지 않고 남긴 편집을 이어서 씁니다/)).toBeTruthy()
    // Dropped from the banner: gone from the browser, and the page shows no banner.
    fireEvent.click(screen.getByRole('button', { name: '편집 종료' }))
    fireEvent.click(await screen.findByRole('button', { name: '계속 편집' }))
    cleanup()
    // From here the only draft in the browser is an older one (this tab had taken the first one over as its own).
    localStorage.removeItem(`${key}:me`)
    localStorage.setItem(key, JSON.stringify({ ...kept, baseRevision: 2 }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const stale = (await screen.findByText(/그 뒤에 다른 사람이 문서를 저장했습니다/)).closest('.doc-banner') as HTMLElement
    fireEvent.click(within(stale).getByRole('button', { name: '편집 버리기' }))
    await waitFor(() => expect(screen.queryByText(/저장하지 않은 편집이 남아 있습니다/)).toBeNull())
    expect(Object.keys(localStorage).filter((name) => name.startsWith(key))).toEqual([])
  })

  it('cannot save without a title', async () => {
    api.getDoc.mockResolvedValue(page({ title: '' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    const save = await screen.findByRole('button', { name: '저장' })
    expect((save as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('문서 제목'), { target: { value: '   ' } })
    expect((save as HTMLButtonElement).disabled).toBe(true)
    expect(api.saveDoc).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('문서 제목'), { target: { value: '이름' } })
    expect((save as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps the draft when someone saved first, shows mine next to the latest, and discarding mine loads the latest', async () => {
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockRejectedValue(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('button', { name: '저장' })
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'remote', updatedBy: 'u2', updatedAt: '2026-12-11T01:00:00Z' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    expect(screen.getByText('저장하지 못함')).toBeTruthy()
    expect(within(panel).getByText(/박민호/)).toBeTruthy()
    expect(within(panel).getByText('draft')).toBeTruthy()
    expect(within(panel).getByText('remote')).toBeTruthy()
    // X2-13: the panel's heading takes the focus, so a person deep in a long text is brought to it.
    expect(document.activeElement).toBe(within(panel).getByRole('heading', { name: '다른 사람이 먼저 이 문서를 저장했습니다' }))
    // M63: the button says it drops my text, and asks once more; going back keeps it.
    fireEvent.click(within(panel).getByRole('button', { name: '내 변경 버리기…' }))
    const ask = await screen.findByRole('dialog', { name: '내 변경을 버릴까요?' })
    fireEvent.click(within(ask).getByRole('button', { name: '취소' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value).toBe('draft')
    fireEvent.click(within(panel).getByRole('button', { name: '내 변경 버리기…' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '내 변경 버리고 최신 내용 불러오기' }))
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value).toBe('remote'))
  })

  it('SI-08: keeping my draft never overwrites what someone else saved: the next save still sends the old revision', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: 'BASE\n' }))
    api.saveDoc.mockRejectedValue(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'BASE\n\n건우 문단\n' } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'BASE\n\n민호 문단\n', updatedBy: 'u2' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    fireEvent.click(within(panel).getByRole('button', { name: '내 초안 유지' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalledTimes(2))
    for (const call of api.saveDoc.mock.calls) expect(call[1]).toMatchObject({ expectedRevisionNo: 3 })
    expect(await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })).toBeTruthy()
  })

  it('SI-08: re-applying puts my changes on top of the latest; where both wrote, both stay marked and saving waits', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '제목\n소개\n첫 문단\n끝\n' }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
    fireEvent.change(input, { target: { value: '제목\n소개\n첫 문단 (건우)\n끝\n건우 추가\n' } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: '제목 (민호)\n소개\n첫 문단\n끝\n민호 추가\n', updatedBy: 'u2' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    // L21: people are named with the time; revision numbers are not for them.
    expect(within(panel).queryByText(/r\d/)).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    const merged = await waitFor(() => {
      const value = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value
      expect(value).toContain('제목 (민호)')
      return value
    })
    expect(merged.split('\n')).toEqual(['제목 (민호)', '소개', '첫 문단 (건우)', '끝', '<<<<<<< 내 변경', '건우 추가', '=======', '민호 추가', '>>>>>>> 최신 (박민호)', ''])
    // PFI-129: the count sits in a bar under the tools (with its two buttons); a screen reader is told once, by the page.
    const bar = document.querySelector<HTMLElement>('[data-doc-marks]')!
    expect(within(bar).getByText(/겹치는 부분 1곳이 본문에 표시/)).toBeTruthy()
    expect(bar.closest('.md-top')).not.toBeNull()
    expect(within(bar).getAllByRole('button').map((button) => button.textContent)).toEqual(['첫 번째로 이동', '다음'])
    expect(bar.getAttribute('role')).toBeNull()
    expect(document.querySelector('[data-doc-announce]')!.textContent).toBe('겹치는 부분 1곳이 표시되었습니다. 첫 번째 위치로 이동했습니다.')
    // L21: the caret waits at the first marked part.
    const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
    await waitFor(() => expect(document.activeElement).toBe(box))
    expect(box.selectionStart).toBe(merged.indexOf('<<<<<<< 내 변경'))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    expect(await screen.findByText(/표시된 부분을 정리한 뒤/)).toBeTruthy()
    // L21: one message for a refused save, not a second "저장하지 못함" alert.
    expect(screen.getAllByRole('alert').map((node) => node.textContent)).toEqual([expect.stringMatching(/표시된 부분을 정리한 뒤/)])
    expect(api.saveDoc).toHaveBeenCalledTimes(1)
    api.saveDoc.mockResolvedValueOnce(page({ revisionNo: 5 }))
    fireEvent.change(screen.getByRole('textbox', { name: '문서 본문' }), { target: { value: '제목 (민호)\n소개\n첫 문단 (건우)\n끝\n건우 추가\n민호 추가\n' } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenLastCalledWith('p1', { expectedRevisionNo: 4, title: '회의록', contentMd: '제목 (민호)\n소개\n첫 문단 (건우)\n끝\n건우 추가\n민호 추가\n' }))
  })

  it('SI-08: overwriting is explicit, names who saved, and first keeps their text as a Version', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: 'BASE' }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict')).mockResolvedValueOnce(page({ revisionNo: 5, contentMd: 'mine' }))
    api.createDocVersion.mockResolvedValue({ versionNo: 3, title: '회의록', sourceRevisionNo: 4, createdBy: 'u1', createdByName: 'Alice', createdAt: '', isCurrent: true })
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'mine' } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'theirs', updatedBy: 'u2', hasUnversionedChanges: true }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    fireEvent.click(within(panel).getByRole('button', { name: '덮어쓰기…' }))
    const dialog = await screen.findByRole('dialog', { name: '내 초안으로 덮어쓰기' })
    expect(within(dialog).getByText(/박민호/)).toBeTruthy()
    expect(api.createDocVersion).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '버전으로 남기고 덮어쓰기' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenLastCalledWith('p1', { expectedRevisionNo: 4, title: '회의록', contentMd: 'mine' }))
    expect(api.createDocVersion).toHaveBeenCalledWith('p1', 4)
    expect(api.createDocVersion.mock.invocationCallOrder[0]!).toBeLessThan(api.saveDoc.mock.invocationCallOrder[1]!)
  })

  it('PFI-129: the bar under the tools walks the marked parts, wraps, and goes away with the last one, said once', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: 'a\nb\nc\nd\ne\nf\n' }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'a\nB1\nc\nd\nE1\nf\n' } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'a\nB2\nc\nd\nE2\nf\n', updatedBy: 'u2' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
    await waitFor(() => expect(box.value).toContain('<<<<<<< 내 변경'))
    const bar = document.querySelector<HTMLElement>('[data-doc-marks]')!
    expect(within(bar).getByText(/겹치는 부분 2곳/)).toBeTruthy()
    expect(document.querySelector('[data-doc-announce]')!.textContent).toBe('겹치는 부분 2곳이 표시되었습니다. 첫 번째 위치로 이동했습니다.')
    const starts = box.value.split('\n').reduce<number[]>((out, line, index, lines) => (line === '<<<<<<< 내 변경' ? [...out, lines.slice(0, index).join('\n').length + (index > 0 ? 1 : 0)] : out), [])
    expect(starts).toHaveLength(2)
    await waitFor(() => expect(box.selectionStart).toBe(starts[0]))
    // Next goes to the second part, the focus stays in the text, and the one after it wraps to the first.
    fireEvent.click(within(bar).getByRole('button', { name: '다음' }))
    expect(box.selectionStart).toBe(starts[1])
    expect(document.activeElement).toBe(box)
    fireEvent.click(within(bar).getByRole('button', { name: '다음' }))
    expect(box.selectionStart).toBe(starts[0])
    fireEvent.click(within(bar).getByRole('button', { name: '다음' }))
    fireEvent.click(within(bar).getByRole('button', { name: '첫 번째로 이동' }))
    expect(box.selectionStart).toBe(starts[0])
    // Settling the first part leaves one, still counted; the last one removes the bar and is said once.
    fireEvent.change(box, { target: { value: 'a\nB1\nB2\nc\nd\n<<<<<<< 내 변경\nE1\n=======\nE2\n>>>>>>> 최신 (박민호)\nf\n' } })
    expect(within(document.querySelector<HTMLElement>('[data-doc-marks]')!).getByText(/겹치는 부분 1곳/)).toBeTruthy()
    expect(document.querySelector('[data-doc-announce]')!.textContent).toBe('겹치는 부분 2곳이 표시되었습니다. 첫 번째 위치로 이동했습니다.')
    fireEvent.change(box, { target: { value: 'a\nB1\nB2\nc\nd\nE1\nE2\nf\n' } })
    expect(document.querySelector('[data-doc-marks]')).toBeNull()
    expect(document.querySelector('[data-doc-announce]')!.textContent).toBe('겹치는 부분을 모두 정리했습니다.')
  })

  it('PFI-129: from Preview the bar goes back to Write with the caret at the marked part', async () => {
    // Preview keeps the place with a ResizeObserver, which jsdom does not have.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    api.getDoc.mockResolvedValue(page({ contentMd: 'a\nb\nc\n' }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'a\nB1\nc\n' } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'a\nB2\nc\n', updatedBy: 'u2' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
    await waitFor(() => expect(box.value).toContain('<<<<<<< 내 변경'))
    fireEvent.click(screen.getByRole('tab', { name: '미리보기' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: '미리보기' }).getAttribute('aria-selected')).toBe('true'))
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-doc-marks]')!).getByRole('button', { name: '첫 번째로 이동' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: '작성' }).getAttribute('aria-selected')).toBe('true'))
    await waitFor(() => expect(document.activeElement).toBe(box))
    expect(box.selectionStart).toBe(box.value.indexOf('<<<<<<< 내 변경'))
    vi.unstubAllGlobals()
  })

  it('SI-08: a draft kept from before a reload re-applies on top of the latest from the text it started from', async () => {
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1', JSON.stringify({
      v: 2, markdown: 'a\nb mine\nc', title: '회의록', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt: Date.now(), baseMarkdown: 'a\nb\nc',
    }))
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'a\nb\nc\nd theirs', updatedBy: 'u2' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '이어서 편집' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value).toBe('a\nb mine\nc\nd theirs'))
  })

  it('R1: the marked disagreement stays with the draft: after a remount Save is still refused, and saves once settled', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: 'BASE\n' }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'BASE\n건우\n' } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'BASE\n민호\n', updatedBy: 'u2' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value).toContain('<<<<<<< 내 변경'))
    await waitFor(() => expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:me')).toContain('<<<<<<< 내 변경'))
    cleanup()

    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '이어서 편집' }))
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
    await waitFor(() => expect(input.value).toContain('<<<<<<< 내 변경'))
    fireEvent.change(input, { target: { value: `${input.value}\n추가` } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    expect(await screen.findByText(/표시된 부분을 정리한 뒤/)).toBeTruthy()
    expect(api.saveDoc).toHaveBeenCalledTimes(1)
    api.saveDoc.mockResolvedValueOnce(page({ revisionNo: 5 }))
    fireEvent.change(input, { target: { value: 'BASE\n건우\n민호\n' } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenLastCalledWith('p1', { expectedRevisionNo: 4, title: '회의록', contentMd: 'BASE\n건우\n민호\n' }))
  })

  it('R2: when both changed the title, re-applying keeps mine and names theirs', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: 'BASE' }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByLabelText('문서 제목'), { target: { value: '건우 제목' } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'BASE', title: '민호 제목', updatedBy: 'u2' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('문서 제목').value).toBe('건우 제목'))
    expect(screen.getByText(/박민호님의 제목 "민호 제목"/)).toBeTruthy()
  })

  it('SI-10: a save in this tab leaves the unsaved draft of another open tab, and says that tab is writing', async () => {
    vi.stubGlobal('navigator', { ...navigator, locks: { request: vi.fn(() => new Promise(() => undefined)), query: vi.fn(async () => ({ held: [{ name: 'penfii.tab:tab2' }] })) } })
    const other = JSON.stringify({ v: 2, markdown: 'TAB2-TEXT', title: '회의록', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt: Date.now(), baseMarkdown: '' })
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:tab2', other)
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: 'TAB1-TEXT' }))
    try {
      mount(<DocPageView workspaceId="w" docId="p1" />)
      fireEvent.click(await screen.findByRole('button', { name: '편집' }))
      expect(await screen.findByText(/다른 탭에서 이 문서를 편집하고 있습니다/)).toBeTruthy()
      const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
      expect(input.value).toBe('')
      fireEvent.change(input, { target: { value: 'TAB1-TEXT' } })
      await waitFor(() => expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:me')).toContain('TAB1-TEXT'))
      fireEvent.click(screen.getByRole('button', { name: '저장' }))
      await waitFor(() => expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:me')).toBeNull())
      expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:tab2')).toBe(other)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('M52: continues the newest draft of a closed tab and says how many other drafts are left', async () => {
    const kept = (markdown: string, savedAt: number) => JSON.stringify({ v: 2, markdown, title: '회의록', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt, baseMarkdown: '' })
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:old', kept('older draft', Date.now() - 60_000))
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:closed', kept('newest draft', Date.now()))
    api.getDoc.mockResolvedValue(page())
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '이어서 편집' }))
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value).toBe('newest draft'))
    expect(screen.getByText(/다른 초안이 1개 더 있습니다/)).toBeTruthy()
    expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:old')).not.toBeNull()
    expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:closed')).toBeNull()
  })

  it('PFI-245: the editor shows what was taken over, not the older draft that was found', async () => {
    const kept = (markdown: string) => JSON.stringify({ v: 2, markdown, title: '회의록', baseRevision: 3, restoredFrom: null, staleRestricted: 0, savedAt: Date.now(), baseMarkdown: '' })
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:closed', kept('found'))
    api.getDoc.mockResolvedValue(page())
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const resume = await screen.findByRole('button', { name: '이어서 편집' })
    const held = holdAdoption('before')
    fireEvent.click(resume)
    await waitFor(() => expect(held.asked()).toBe(true))
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:closed', kept('written since'))
    held.release()
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value).toBe('written since'))
  })

  it('X2-11: a hidden reference never costs my text: the conflict view opens and re-applying carries it as a token of the latest', async () => {
    const old = '[restricted](penfii:restricted/old-token-123)'
    const fresh = '[restricted](penfii:restricted/new-token-456)'
    api.getDoc.mockResolvedValue(page({ contentMd: `intro\n\n참고: ${old}\n\n| 항목 | 상태 |\n| 점검 | 진행 중 |\n` }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' })
    const mine = `소라 머리말\nintro\n\n참고: ${old}\n\n| 항목 | 상태 |\n| 점검 | 진행 중 |\n`
    fireEvent.change(input, { target: { value: mine } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: `intro\n\n참고: ${fresh}\n\n| 항목 | 상태 |\n| 점검 | 보류 (유나) |\n` }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    // Nothing was taken out of what I wrote, and no choice outside the panel can drop it.
    expect(input.value).toBe(mine)
    expect(screen.queryByRole('button', { name: '최신 내용 불러오기' })).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    const merged = `소라 머리말\nintro\n\n참고: ${fresh}\n\n| 항목 | 상태 |\n| 점검 | 보류 (유나) |\n`
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value).toBe(merged))
    api.saveDoc.mockResolvedValue(page({ revisionNo: 5, contentMd: merged }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenLastCalledWith('p1', expect.objectContaining({ expectedRevisionNo: 4, contentMd: merged })))
  })

  it('X2-11: a reference my side can no longer carry is said, and the text around it stays', async () => {
    const old = '[restricted](penfii:restricted/old-token-123)'
    api.getDoc.mockResolvedValue(page({ contentMd: `참고: ${old}\n\n끝\n` }))
    api.saveDoc.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'conflict'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: `참고 (소라): ${old}\n\n끝\n` } })
    api.getDoc.mockResolvedValue(page({ revisionNo: 4, contentMd: '참고 (유나): 없음\n\n끝\n' }))
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    const panel = await screen.findByRole('region', { name: '다른 사람이 먼저 이 문서를 저장했습니다' })
    fireEvent.click(within(panel).getByRole('button', { name: '최신 위에 다시 적용' }))
    const value = await waitFor(() => {
      const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '문서 본문' }).value
      expect(text).toContain('참고 (소라): ')
      return text
    })
    expect(value).not.toContain('old-token')
    expect(value).toContain('참고 (유나): 없음')
    expect(screen.getByText(/숨겨진 참조 1개는/)).toBeTruthy()
  })

  it('Finish editing leaves at once when nothing changed and asks before leaving a draft: save and finish, keep editing, or discard', async () => {
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockResolvedValue(page({ revisionNo: 4 }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.click(await screen.findByRole('button', { name: '편집 종료' }))
    expect(await screen.findByRole('button', { name: '편집' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '편집' }))
    await screen.findByRole('button', { name: '저장' })
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: '편집 종료' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('편집을 마칠까요?')
    // Keep editing: the draft is untouched.
    fireEvent.click(within(dialog).getByRole('button', { name: '계속 편집' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText('저장하지 않은 변경')).toBeTruthy()
    // Discard and leave: nothing is sent.
    fireEvent.click(screen.getByRole('button', { name: '편집 종료' }))
    fireEvent.click(await screen.findByRole('button', { name: '버리고 나가기' }))
    expect(await screen.findByRole('button', { name: '편집' })).toBeTruthy()
    expect(api.saveDoc).not.toHaveBeenCalled()
  })

  it('Ctrl+S saves a changed draft, does nothing when nothing changed, and never lets the browser save the page', async () => {
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockResolvedValue(page({ revisionNo: 4 }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('button', { name: '저장' })
    // The shortcut's listener is added by an effect that runs after the editing screen is drawn; flush it instead of racing it.
    await act(async () => {})
    const clean = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true })
    document.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(true)
    expect(api.saveDoc).not.toHaveBeenCalled()
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    const changed = new KeyboardEvent('keydown', { key: 'S', metaKey: true, bubbles: true, cancelable: true })
    document.dispatchEvent(changed)
    expect(changed.defaultPrevented).toBe(true)
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalledTimes(1))
    // Saved, and still writing (M39).
    await waitFor(() => expect(document.getElementById('doc-edit-status')?.textContent).toMatch(/^저장됨 · /))
    expect(screen.getByRole('textbox', { name: '문서 본문' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '편집 종료' }))
    expect(await screen.findByRole('button', { name: '편집' })).toBeTruthy()
    // Reading again: the shortcut is the browser's.
    const reading = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true })
    document.dispatchEvent(reading)
    expect(reading.defaultPrevented).toBe(false)
  })

  it('Save and finish saves the draft and leaves, and says so in a notice', async () => {
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockResolvedValue(page({ revisionNo: 4 }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('button', { name: '저장' })
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: '편집 종료' }))
    fireEvent.click(await screen.findByRole('button', { name: '저장하고 종료' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: '편집' })).toBeTruthy()
    expect(screen.getAllByText('저장했습니다').length).toBeGreaterThan(0)
  })

  it('keeps Save off while nothing has changed, says Saved, and shows Saving, Save failed and Retry', async () => {
    api.getDoc.mockResolvedValue(page({ updatedAt: '2026-10-23T05:00:00Z' }))
    let fail = true
    let release: () => void = () => undefined
    api.saveDoc.mockImplementation(() => new Promise((resolve, reject) => { release = () => (fail ? reject(new Error('down')) : resolve(page({ revisionNo: 4 }))) }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    const save = (await screen.findByRole('button', { name: '저장' })) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    expect(document.getElementById('doc-edit-status')?.textContent).toMatch(/^저장됨 · /)
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    expect(await screen.findByText('저장 중…')).toBeTruthy()
    await act(async () => { release() })
    expect(await screen.findByText('저장하지 못함')).toBeTruthy()
    // The failure stays, the draft is still here, and the button now says what it does.
    expect(screen.getByRole('alert').textContent).toBe('저장하지 못함')
    fail = false
    fireEvent.click(screen.getByRole('button', { name: '다시 저장' }))
    await act(async () => { release() })
    await waitFor(() => expect(document.getElementById('doc-edit-status')?.textContent).toMatch(/^저장됨 · /))
    expect(save.disabled).toBe(true)
    expect(api.saveDoc).toHaveBeenCalledTimes(2)
  })

  it('asks before any navigation leaves an unsaved draft', async () => {
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockResolvedValue(page({ revisionNo: 4 }))
    const router = createMemoryRouter(
      [
        { path: '/w/:workspaceId/docs', element: <DocPageView workspaceId="w" docId="p1" /> },
        { path: '/elsewhere', element: <p>다른 곳</p> },
      ],
      { initialEntries: ['/w/w/docs?doc=p1'] },
    )
    renderWithProviders(<RouterProvider router={router} />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('button', { name: '저장' })
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    // A change: another page, another section, and back are all held until the person decides.
    void router.navigate('/w/w/docs?doc=p2')
    fireEvent.click(await screen.findByRole('button', { name: '계속 편집' }))
    await waitFor(() => expect(router.state.location.search).toBe('?doc=p1'))
    void router.navigate('/elsewhere')
    fireEvent.click(await screen.findByRole('button', { name: '버리고 이동' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'))
    expect(api.saveDoc).not.toHaveBeenCalled()
  })

  it('offers Save and leave when navigation is held, and leaves only if the save worked', async () => {
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(page({ revisionNo: 4 }))
    const router = createMemoryRouter(
      [
        { path: '/w/:workspaceId/docs', element: <DocPageView workspaceId="w" docId="p1" /> },
        { path: '/elsewhere', element: <p>다른 곳</p> },
      ],
      { initialEntries: ['/w/w/docs?doc=p1'] },
    )
    renderWithProviders(<RouterProvider router={router} />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('button', { name: '저장' })
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    void router.navigate('/elsewhere')
    fireEvent.click(await screen.findByRole('button', { name: '저장하고 이동' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalledTimes(1))
    // The save failed: still here, the failure is shown.
    expect(await screen.findByText('저장하지 못함')).toBeTruthy()
    // The failure text and the answer to the held navigation (reset, which closes the question) are two steps of the
    // same click, and the text can be there first. The second navigation starts only once the first was answered:
    // otherwise it meets the question of the first one, still open, and its click would answer that one.
    await waitFor(() => expect(screen.queryByRole('button', { name: '저장하고 이동' })).toBeNull())
    expect(router.state.location.pathname).toBe('/w/w/docs')
    void router.navigate('/elsewhere')
    fireEvent.click(await screen.findByRole('button', { name: '저장하고 이동' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'))
    expect(api.saveDoc).toHaveBeenCalledTimes(2)
  })

  it('does not hold navigation after the draft was saved', async () => {
    api.getDoc.mockResolvedValue(page())
    api.saveDoc.mockResolvedValue(page({ revisionNo: 4 }))
    const router = createMemoryRouter(
      [
        { path: '/w/:workspaceId/docs', element: <DocPageView workspaceId="w" docId="p1" /> },
        { path: '/elsewhere', element: <p>다른 곳</p> },
      ],
      { initialEntries: ['/w/w/docs?doc=p1'] },
    )
    renderWithProviders(<RouterProvider router={router} />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('button', { name: '저장' })
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(document.getElementById('doc-edit-status')?.textContent).toMatch(/^저장됨 · /))
    await router.navigate('/elsewhere')
    expect(router.state.location.pathname).toBe('/elsewhere')
  })

  it('shows a notice for a page without a title and keeps Create Version off until it has one', async () => {
    api.getDoc.mockResolvedValue(page({ title: '', hasUnversionedChanges: true }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    expect(await screen.findByText(/이 문서에는 제목이 없습니다/)).toBeTruthy()
    expect((screen.getByRole('button', { name: '버전 만들기' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '편집' }))
    const title = await screen.findByLabelText('문서 제목')
    expect(document.activeElement).toBe(title)
    // A focus already scheduled by the comment editor must not reclaim the next frame.
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(document.activeElement).toBe(title)
  })

  it('Create Version freezes the saved page with its revision; an unchanged page is refused and disabled', async () => {
    api.getDoc.mockResolvedValue(page())
    api.createDocVersion.mockResolvedValue({ versionNo: 3 })
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '버전 만들기' }))
    await waitFor(() => expect(api.createDocVersion).toHaveBeenCalledWith('p1', 3))
    expect(await screen.findByText('버전을 만들었습니다 (버전 3)')).toBeTruthy()
    expect(api.saveDoc).not.toHaveBeenCalled()

    cleanup()
    api.getDoc.mockResolvedValue(page({ hasUnversionedChanges: false }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const button = await screen.findByRole('button', { name: '버전 만들기' })
    expect((button as HTMLButtonElement).disabled).toBe(true)
  })

  it('says so when the server finds nothing new to freeze', async () => {
    api.getDoc.mockResolvedValue(page())
    api.createDocVersion.mockRejectedValue(new ApiError(422, 'doc_version_unchanged', 'same'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '버전 만들기' }))
    expect(await screen.findByText('마지막 버전 이후 저장된 변경이 없습니다')).toBeTruthy()
  })

  it('History lists only created Versions; Restore asks, then the server puts the Version back as a new revision', async () => {
    api.getDoc.mockResolvedValue(page())
    api.getDocVersions.mockResolvedValue({ items: [{ ...version({ versionNo: 2, title: '둘째', via: 'Codex' }), isCurrent: false }, version()], nextBefore: null })
    api.restoreDocVersion.mockResolvedValue({ ...page({ title: '첫 제목', contentMd: 'old', revisionNo: 4 }), restoredVersionNo: 1, keptVersionNo: 3 })
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '기록' }))
    expect(await screen.findByText('버전 2')).toBeTruthy()
    expect(screen.getByText('버전 1')).toBeTruthy()
    // The app that made a Version follows the person's name; a Version made without one says nothing.
    expect(screen.getAllByText(/앱을 통해/).map((chip) => chip.textContent)).toEqual(['Codex 앱을 통해'])
    fireEvent.click(screen.getAllByRole('button', { name: '복원' }).at(-1)!)
    // Nothing is sent before the person confirms, and no draft is opened: the server does the restore.
    expect(await screen.findByText(/버전 1을\(를\) 지금 복원할까요/)).toBeTruthy()
    expect(api.restoreDocVersion).not.toHaveBeenCalled()
    expect(api.getDocVersion).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '복원' }))
    await waitFor(() => expect(api.restoreDocVersion).toHaveBeenCalledWith('p1', 1, 3))
    expect(api.saveDoc).not.toHaveBeenCalled()
    expect(api.createDocVersion).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: '문서 본문' })).toBeNull()
  })

  it('a Restore answered 409 reloads the page and says so; it never opens an editor with the Version text', async () => {
    api.getDoc.mockResolvedValue(page())
    api.getDocVersions.mockResolvedValue({ items: [version()], nextBefore: null })
    api.restoreDocVersion.mockRejectedValue(new ApiError(409, 'version_conflict', 'stale'))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '기록' }))
    fireEvent.click(await screen.findByRole('button', { name: '복원' }))
    fireEvent.click(await screen.findByRole('button', { name: '복원' }))
    await waitFor(() => expect(api.restoreDocVersion).toHaveBeenCalled())
    await waitFor(() => expect(api.getDoc.mock.calls.length).toBeGreaterThan(1))
    expect(screen.queryByRole('textbox', { name: '문서 본문' })).toBeNull()
  })

  it('follows a heading link inside a Version preview to that Version\'s own heading', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '## 세부 사항\n' }))
    api.getDocVersions.mockResolvedValue({ items: [version()], nextBefore: null })
    api.getDocVersion.mockResolvedValue(version({ contentMd: '[아래로](#끝)\n\n## 끝\n' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '기록' }))
    fireEvent.click(await screen.findByRole('button', { name: '보기' }))
    const link = await screen.findByRole('link', { name: '아래로' })
    const target = document.getElementById('version-p1-1-끝')!
    expect(target).not.toBeNull()
    const scroll = vi.fn()
    target.scrollIntoView = scroll
    fireEvent.click(link)
    expect(scroll).toHaveBeenCalled()
  })

  it('posts a comment with a neutral Markdown link for the mentioned person', async () => {
    api.getDoc.mockResolvedValue(page())
    api.searchDirectory.mockResolvedValue({ query: 'b', results: [{ type: 'person', id: '10000000-0000-4000-8000-000000000002', title: 'Bob Lee', subtitle: '', person: { id: '10000000-0000-4000-8000-000000000002', displayName: 'Bob Lee', username: null, email: '', organizationId: 'o', organizationName: 'Acme', affiliation: [] } }] })
    api.createDocComment.mockResolvedValue({})
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const box = await screen.findByRole('textbox', { name: /댓글을 입력하세요/ })
    fireEvent.input(box, { target: { value: '@Bo' } })
    ;(box as HTMLTextAreaElement).setSelectionRange(3, 3)
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Bob Lee/ }))
    expect((box as HTMLTextAreaElement).value).toContain('[@Bob Lee](penfii:user/10000000-0000-4000-8000-000000000002)')
    fireEvent.change(box, { target: { value: (box as HTMLTextAreaElement).value + '확인 부탁' } })
    fireEvent.click(screen.getByRole('button', { name: '댓글 달기' }))
    await waitFor(() => expect(api.createDocComment).toHaveBeenCalled())
    expect(api.createDocComment).toHaveBeenCalledWith('p1', '[@](penfii:user/10000000-0000-4000-8000-000000000002) 확인 부탁', [])
  })

  it('holds back a new or edited comment over the server\'s size limit and says how large it is', async () => {
    api.getDoc.mockResolvedValue(page())
    api.getDocComments.mockResolvedValue({ items: [{ id: 'c1', authorId: 'u1', authorName: 'Alice', createdAt: '2026-10-20T00:00:00Z', editedAt: null, bodyMd: 'short', version: 1, attachments: [] }], nextCursor: null })
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const tooLong = 'a'.repeat(65_537)
    const box = await screen.findByRole('textbox', { name: /댓글을 입력하세요/ })
    fireEvent.change(box, { target: { value: tooLong } })
    expect((screen.getByRole('button', { name: '댓글 달기' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('65537 / 65536 바이트')).toBeTruthy()
    fireEvent.change(box, { target: { value: 'a'.repeat(65_536) } })
    expect((screen.getByRole('button', { name: '댓글 달기' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.change(box, { target: { value: '' } })

    fireEvent.click(await screen.findByRole('button', { name: /님의 댓글 더보기/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '수정' }))
    const edit = await screen.findByRole('textbox', { name: '수정' })
    fireEvent.change(edit, { target: { value: tooLong } })
    const save = screen.getByRole('button', { name: '저장' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.keyDown(edit, { key: 'Enter', ctrlKey: true })
    expect(api.editDocComment).not.toHaveBeenCalled()
    expect(api.createDocComment).not.toHaveBeenCalled()
  })

  it('edit view offers only Save and Finish editing (History and Restore live in the read view)', async () => {
    api.getDoc.mockResolvedValue(page())
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    await screen.findByRole('button', { name: '저장' })
    expect(screen.queryByRole('button', { name: '기록' })).toBeNull()
    expect(screen.getByRole('button', { name: '편집 종료' })).toBeTruthy()
    expect(document.getElementById('doc-edit-status')?.textContent).toMatch(/^저장됨/)
  })

  it('says why Save is off while the title is empty, and turns it on as soon as one is typed', async () => {
    api.getDoc.mockResolvedValue(page({ title: '' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    const save = (await screen.findByRole('button', { name: '저장' })) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    expect(screen.getByText('제목을 입력하면 저장할 수 있습니다')).toBeTruthy()
    expect(save.title).toBe('제목을 입력하면 저장할 수 있습니다')
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: 'draft' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('문서 제목'), { target: { value: 'ㄱ' } })
    expect(save.disabled).toBe(false)
    expect(screen.getByText('저장하지 않은 변경')).toBeTruthy()
  })

  it('tells a reader of an empty page that nothing is written yet, without offering to write', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '  \n', myRole: 'VIEWER', rights: { edit: false, manage: false } }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    expect(await screen.findByText('비어 있는 문서입니다')).toBeTruthy()
    expect(screen.getByText('아직 이 페이지에 작성된 내용이 없습니다.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '쓰기 시작' })).toBeNull()
  })

  it('offers no Edit or Create Version to someone who may only read, but shows the page and History', async () => {
    api.getDoc.mockResolvedValue(page({ rights: { edit: false, manage: false }, myRole: null }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    expect(await screen.findByText('이 문서는 볼 수만 있습니다.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '편집' })).toBeNull()
    expect(screen.queryByRole('button', { name: '버전 만들기' })).toBeNull()
    expect(screen.getByRole('button', { name: '기록' })).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: '문서 본문' })).toBeNull()
    // Comments are not an edit right: the same person can comment.
    expect(screen.getByRole('textbox', { name: '댓글을 입력하세요 (@로 사람을 언급)' })).toBeTruthy()
  })
})

describe('Where a page is (PR-24)', () => {
  const deep = [node('a', null, '1단계 기획'), node('b', 'a', '2단계 설계'), node('c', 'b', '3단계 아주 긴 이름의 상세 설계 문서'), node('d', null, '다른 문서')]

  it('reaches every page above the open one from the crumb, each a link to it', async () => {
    api.getDocTree.mockResolvedValue(deep)
    api.getDoc.mockResolvedValue(page({ id: 'p1', parentId: 'c', title: '회의록' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const crumb = await screen.findByRole('navigation', { name: '문서' })
    // The top page and the parent are named; the pages between fold behind "…" so neither is cut to nothing.
    await waitFor(() => expect(within(crumb).getAllByRole('link').map((link) => link.textContent)).toEqual(['문서', '1단계 기획', '3단계 아주 긴 이름의 상세 설계 문서']))
    fireEvent.click(within(crumb).getByRole('button', { name: '상위 페이지 더 보기' }))
    expect((await screen.findByRole('link', { name: '2단계 설계' })).getAttribute('href')).toContain('doc=b')
    expect(within(crumb).getByText('회의록').closest('[aria-current="page"]')).not.toBeNull()
  })

  it('gives a cut-off row its full name, and keeps the opened pages open when the tree comes back', async () => {
    api.getDocTree.mockResolvedValue(deep)
    const first = mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => {}} />)
    // The button names the page it opens (several parents share the action).
    fireEvent.click(await screen.findByRole('button', { name: '펼치기: 1단계 기획' }))
    expect((await screen.findByRole('link', { name: '2단계 설계' })).getAttribute('title')).toBe('2단계 설계')
    first.unmount()
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => {}} />)
    expect(await screen.findByRole('link', { name: '2단계 설계' })).toBeTruthy()
  })

  it('shows the places in the move dialog indented under their parents', async () => {
    api.previewMoveDoc.mockResolvedValue({ ok: true, plan: { pages: 1, fromProjectId: null, toProjectId: null, changesProject: false, newParentId: null } })
    mount(<MoveDocDialog workspaceId="w" node={deep[3]!} nodes={deep} onClose={() => {}} onMove={() => {}} />)
    const place = await screen.findByRole('combobox', { name: '위치' })
    const texts = within(place).getAllByRole('option').map((option) => option.textContent ?? '')
    expect(texts.slice(1)).toEqual(['1단계 기획', '\u00a0\u00a0\u00a02단계 설계', '\u00a0\u00a0\u00a0\u00a0\u00a0\u00a03단계 아주 긴 이름의 상세 설계 문서'])
  })
})

describe('The chosen page is marked over its whole row (L20)', () => {
  it('indents inside the highlighted row, not outside it, also in the "프로젝트 없음" group', async () => {
    api.getDocTree.mockResolvedValue([node('a', null, '루트'), node('b', 'a', '하위')])
    mount(<DocTree workspaceId="w" selectedId="b" onSelect={() => {}} />)
    const row = (await screen.findByRole('link', { name: '하위' })).closest('.doc-tree-row') as HTMLElement
    expect(row.classList.contains('is-selected')).toBe(true)
    expect((row.parentElement as HTMLElement).style.paddingLeft).toBe('')
    expect(row.style.paddingLeft).toBe('18px')
  })
})

describe('The page itself offers what the tree offers (PR-25)', () => {
  const tree = () => [node('p1', null, '회의록'), node('a', null, '루트')]

  it('lists Move, New sub-page, Copy link and Delete in the page menu, and each one works from there', async () => {
    api.getDocTree.mockResolvedValue(tree())
    api.getDoc.mockResolvedValue(page())
    api.previewMoveDoc.mockResolvedValue({ ok: true, plan: { pages: 1, fromProjectId: null, toProjectId: null, changesProject: false, newParentId: null } })
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const openMenu = async () => fireEvent.click(await screen.findByRole('button', { name: '더보기' }))

    await openMenu()
    const items = ['이동', '하위 페이지 추가', '링크 복사', '휴지통으로 이동']
    for (const name of items) expect(await screen.findByRole('button', { name })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '이동' }))
    expect(await screen.findByRole('dialog', { name: '문서 이동' })).toBeTruthy()
    fireEvent.click(within(screen.getByRole('dialog', { name: '문서 이동' })).getByRole('button', { name: '돌아가기' }))

    await openMenu()
    fireEvent.click(await screen.findByRole('button', { name: '링크 복사' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/\/w\/w\/docs\?doc=p1$/)))
    expect(await screen.findByText('링크를 복사했습니다.')).toBeTruthy()

    await openMenu()
    fireEvent.click(await screen.findByRole('button', { name: '휴지통으로 이동' }))
    expect(await screen.findByRole('dialog', { name: '문서를 휴지통으로 이동' })).toBeTruthy()
  })

  it('offers only what the person may do: a reader gets Copy link alone', async () => {
    api.getDocTree.mockResolvedValue([{ ...node('p1', null, '회의록'), rights: { edit: false, manage: false } }])
    api.getDoc.mockResolvedValue(page({ rights: { edit: false, manage: false }, myRole: 'VIEWER' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '더보기' }))
    expect(await screen.findByRole('button', { name: '링크 복사' })).toBeTruthy()
    for (const name of ['이동', '하위 페이지 추가', '휴지통으로 이동']) expect(screen.queryByRole('button', { name })).toBeNull()
  })
})

describe('a page the person may no longer read (PFI-241)', () => {
  const refusal = () => new ApiError(403, 'forbidden', 'forbidden')
  /** Opens the page with the app's own cache rules, and starts an edit. */
  async function editing() {
    api.getDoc.mockResolvedValue(page({ contentMd: '원래 본문' }))
    const client = createQueryClient()
    renderWithProviders(<><DocPageView workspaceId="w" docId="p1" /><NoticeHost /></>, { route: '/w/w/docs', path: '/w/:workspaceId/docs', client })
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: '원래 본문\n내가 쓴 문단' } })
    await waitFor(() => expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:me')).toContain('내가 쓴 문단'))
    return client
  }
  const refuse = async (client: ReturnType<typeof createQueryClient>) => {
    api.getDoc.mockRejectedValue(refusal())
    await act(async () => { await client.invalidateQueries({ queryKey: ['doc', 'p1'] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
  }
  const ended = () => screen.queryByRole('heading', { name: '열 수 없는 페이지' })

  it('shows only what the person wrote, not the unchanged title, and stays so while it is read again', async () => {
    const client = await editing()
    await refuse(client)
    expect(ended()).toBeTruthy()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 본문' }).value).toContain('내가 쓴 문단')
    expect(screen.queryByText('회의록')).toBeNull()
    expect(screen.queryByDisplayValue('회의록')).toBeNull()
    // The next read is on the wire: no "loading" in place of the view.
    api.getDoc.mockReturnValue(new Promise(() => undefined))
    await act(async () => { void client.refetchQueries({ queryKey: ['doc', 'p1'] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(ended()).toBeTruthy()
    expect(screen.queryByText('회의록')).toBeNull()
  })

  it('shows nothing of a save answered after the refusal', async () => {
    let answer: (value: DocPage) => void = () => undefined
    api.saveDoc.mockReturnValue(new Promise<DocPage>((resolve) => { answer = resolve }))
    const client = await editing()
    fireEvent.click(screen.getByRole('button', { name: '저장' }))
    await waitFor(() => expect(api.saveDoc).toHaveBeenCalled())
    await refuse(client)
    await act(async () => { answer(page({ title: '회의록', contentMd: '저장된 비밀 본문', revisionNo: 4 })); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(client.getQueryData(['doc', 'p1'])).toBeUndefined()
    expect(ended()).toBeTruthy()
    expect(screen.queryByText('저장된 비밀 본문')).toBeNull()
    expect(screen.queryByText('회의록')).toBeNull()
  })
})

describe('after a refusal, a later failure that passes (PFI-241)', () => {
  const refusal = () => new ApiError(403, 'forbidden', 'forbidden')
  const openDoc = async (client: ReturnType<typeof createQueryClient>) => {
    renderWithProviders(<><DocPageView workspaceId="w" docId="p1" /><NoticeHost /></>, { route: '/w/w/docs', path: '/w/:workspaceId/docs', client })
  }
  const reread = async (client: ReturnType<typeof createQueryClient>, error: ApiError) => {
    api.getDoc.mockRejectedValue(error)
    await act(async () => { await client.invalidateQueries({ queryKey: ['doc', 'p1'] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
  }

  it('keeps the writing of the person on screen', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '원래 본문' }))
    const client = createQueryClient()
    await openDoc(client)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    fireEvent.change(await screen.findByRole('textbox', { name: '문서 본문' }), { target: { value: '내가 쓴 문단' } })
    await waitFor(() => expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:me')).toContain('내가 쓴 문단'))
    await reread(client, refusal())
    await reread(client, new ApiError(503, 'unavailable', 'x'))
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 본문' }).value).toBe('내가 쓴 문단')
  })

  it('does not take a title someone else changed for the person’s own when their draft is continued', async () => {
    localStorage.setItem('penfii.doc.editDraft.v2:u1:p1:me', JSON.stringify({ v: 2, markdown: '내가 쓴 문단', title: '회의록', baseTitle: '회의록', baseRevision: 3, baseMarkdown: '', restoredFrom: null, staleRestricted: 0, savedAt: Date.now() }))
    api.getDoc.mockResolvedValue(page({ title: '남이 바꾼 이름', revisionNo: 4 }))
    const client = createQueryClient()
    await openDoc(client)
    fireEvent.click(await screen.findByRole('button', { name: '이어서 편집' }))
    await waitFor(() => expect(JSON.parse(localStorage.getItem('penfii.doc.editDraft.v2:u1:p1:me')!).baseTitle).toBe('회의록'))
    await screen.findByRole('textbox', { name: '문서 본문' })
    await reread(client, refusal())
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 본문' }).value).toBe('내가 쓴 문단')
    expect(screen.queryByDisplayValue('회의록')).toBeNull()
    expect(screen.queryByText('회의록')).toBeNull()
  })
})

describe('Small things of the last look (PFI-258)', () => {
  it('says that no title matches the sidebar search and leads to the full search with the same words', async () => {
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />)
    fireEvent.change(await screen.findByLabelText('제목 검색'), { target: { value: '결제 & 환불' } })
    expect(await screen.findByText(/제목이 일치하는 문서가 없습니다/)).toBeTruthy()
    expect(screen.queryByText('첫 페이지를 만드세요')).toBeNull()
    const link = screen.getByRole('link', { name: '“결제 & 환불” 전체 검색' })
    const url = new URL(link.getAttribute('href')!, 'http://x')
    expect([url.pathname, url.searchParams.get('q'), url.searchParams.get('tab')]).toEqual(['/w/w/search', '결제 & 환불', 'doc'])
  })

  it('gives focus back to the row when the Move question is closed', async () => {
    api.previewMoveDoc.mockReturnValue(new Promise(() => undefined))
    mount(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />)
    await rowAction('루트', '이동')
    fireEvent(await screen.findByRole('dialog'), new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(document.activeElement?.id).toBe('doc-row-a'))
  })

  it('returns to the Edit button after Escape ends an edit', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '본문' }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '편집' }))
    const body = await screen.findByRole('textbox', { name: '문서 본문' })
    body.focus()
    fireEvent.keyDown(body, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: '편집' })))
  })

  it('keeps the keyboard in the comment box after Ctrl+Enter sends', async () => {
    api.getDoc.mockResolvedValue(page())
    let answer: (value: object) => void = () => undefined
    api.createDocComment.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /댓글을 입력하세요/ })
    box.focus()
    fireEvent.change(box, { target: { value: '확인' } })
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(box.disabled).toBe(true))
    // A browser drops focus from a box that is switched off; this DOM does not, so it is done by hand.
    const elsewhere = document.body.appendChild(document.createElement('input'))
    elsewhere.focus()
    elsewhere.remove()
    expect(document.activeElement).toBe(document.body)
    await act(async () => answer({}))
    await waitFor(() => expect(document.activeElement).toBe(box))
  })

  it('saves a template with Enter in the name field, once', async () => {
    api.getDoc.mockResolvedValue(page({ contentMd: '본문' }))
    api.createDocTemplate.mockReturnValue(new Promise(() => undefined))
    mount(<DocPageView workspaceId="w" docId="p1" />)
    fireEvent.click(await screen.findByRole('button', { name: '더보기' }))
    fireEvent.click(await screen.findByRole('button', { name: '템플릿으로 저장' }))
    const name = within(await screen.findByRole('dialog')).getByRole<HTMLInputElement>('textbox')
    fireEvent.submit(name.closest('form')!)
    fireEvent.submit(name.closest('form')!)
    expect(api.createDocTemplate.mock.calls).toEqual([['w', '회의록', 'p1']])
  })
})
