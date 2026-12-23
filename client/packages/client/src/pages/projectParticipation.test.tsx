import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Space } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), getFavorites: vi.fn(), me: vi.fn(), listPeople: vi.fn(), getProjectPermissions: vi.fn(), getProjectBoard: vi.fn(), getProjectMembers: vi.fn(), getProjectJoinGuide: vi.fn(), getProjectLifecycle: vi.fn(), getProjectStatusSummary: vi.fn() }))
vi.mock('../api', () => ({ api }))
vi.mock('../modules/work/Work', () => ({ Work: () => createElement('p', null, 'INSIDE') }))
vi.mock('../modules/work/PlanningPage', () => ({ PlanningPage: () => createElement('p', null, 'INSIDE') }))
vi.mock('../modules/docs/DocsScreen', () => ({ DocsScreen: () => createElement('p', null, 'INSIDE') }))
vi.mock('../modules/work/Timeline', () => ({ TimelinePage: () => createElement('p', null, 'INSIDE') }))
vi.mock('../modules/work/ReportPanels', () => ({ StatusSummary: () => createElement('p', null, 'INSIDE') }))
vi.mock('../modules/personal/PinsPanel', () => ({ PinsPanel: () => createElement('p', null, 'INSIDE') }))
vi.mock('../modules/personal/SavedButtons', () => ({ FavoriteButton: () => null }))
vi.mock('../modules/attention/WatchButton', () => ({ WatchButton: () => null }))
vi.mock('../modules/attention/ProjectSettings', () => ({ ProjectSettings: () => createElement('p', null, 'INSIDE'), SettingsLink: () => null }))
vi.mock('../shell/create', () => ({ useCreate: () => () => undefined }))
vi.mock('./SpacePage', () => ({ ConversationFrame: () => createElement('p', null, 'INSIDE') }))

import { ProjectsPage } from './ProjectsPage'
import { renderWithProviders } from '../test/renderWithProviders'
import { NoticeHost, dismissNotice } from '../design/notices'
import { forgetUnsent, noteUnsent, planningScope } from '../app/unsent'
import { clearProjectGone, markProjectGone } from '../modules/work/projectGone'
import { ApiError } from '@penfii/api-client'

const space = {
  teams: [],
  projects: [
    { id: 'in', workspaceId: 'w', name: 'Mine', teamIds: [], participating: true },
    { id: 'out', workspaceId: 'w', name: 'Theirs', teamIds: [], participating: false },
  ],
  channels: [],
  dms: [],
} as unknown as Space

function Where() {
  const location = useLocation()
  return <output data-testid="where">{location.pathname + location.search}</output>
}

function mount(path: string) {
  return renderWithProviders(<><Where /><Routes>
      <Route path="/w/:workspaceId/projects" element={<ProjectsPage />} />
      <Route path="/w/:workspaceId/projects/:projectId" element={<ProjectsPage />} />
      <Route path="/w/:workspaceId/projects/:projectId/:view" element={<ProjectsPage />} />
      </Routes></>, { route: path })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'ko-KR')
  api.getSpace.mockResolvedValue(space)
  api.getFavorites.mockResolvedValue([])
  api.me.mockResolvedValue({ id: 'u1' })
  api.listPeople.mockResolvedValue([])
  api.getProjectBoard.mockReturnValue(new Promise(() => undefined))
  api.getProjectMembers.mockResolvedValue([])
  api.getProjectStatusSummary.mockResolvedValue({ distribution: { notStarted: 1, inProgress: 0, done: 2, canceled: 0, total: 3 } })
  api.getProjectJoinGuide.mockResolvedValue({ projectId: 'out', name: 'Theirs', archived: false, contacts: [] })
  localStorage.removeItem('penfii.recentProjects.w.u1')
})
afterEach(cleanup)

describe('Project participation', () => {
  it('opens on the Projects the person takes part in, and finds every Project in All projects', async () => {
    mount('/w/w/projects')
    expect(await screen.findByRole('link', { name: /Mine/ })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Theirs/ })).toBeNull()
    cleanup()
    mount('/w/w/projects?browse=all')
    const mine = await screen.findByRole('link', { name: /Mine/ })
    const theirs = await screen.findByRole('link', { name: /Theirs/ })
    expect(mine.textContent).toContain('참여 중')
    expect(theirs.textContent).toContain('참여 필요')
  })

  it.each(['', '/docs', '/work', '/planning', '/settings'])('opens a Project inside only for a participant (%s)', async (tab) => {
    mount(`/w/w/projects/in${tab}`)
    expect((await screen.findAllByText('INSIDE')).length).toBeGreaterThan(0)
    expect(screen.queryByText('이 프로젝트에 참여하고 있지 않습니다.')).toBeNull()
  })

  it('keeps showing a Sprint goal typed and not saved when it takes the place of the Planning page', async () => {
    noteUnsent(planningScope('out', 's1'), 'body', 'my goal')
    noteUnsent(planningScope('other', 's2'), 'body', 'another Project’s')
    mount('/w/w/projects/out/planning')
    expect(await screen.findByDisplayValue('my goal')).toBeTruthy()
    expect(screen.getByText('저장하지 않은 스프린트·마일스톤 글')).toBeTruthy()
    expect(screen.queryByText('이 설정을 더 이상 볼 수 없습니다')).toBeNull()
    expect(screen.queryByDisplayValue('another Project’s')).toBeNull()
    forgetUnsent()
  })

  it.each(['', '/docs', '/work', '/planning', '/settings'])('shows only the not-participating state, nothing to create, for a Project the person is not in (%s)', async (tab) => {
    mount(`/w/w/projects/out${tab}`)
    expect(await screen.findByText('이 프로젝트에 참여하고 있지 않습니다.')).toBeTruthy()
    expect(screen.queryByText('INSIDE')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText(/첫 페이지/)).toBeNull()
  })
})

describe('A Project another session moves to the trash (PFI-178)', () => {
  beforeEach(() => { api.getProjectLifecycle.mockRejectedValue(new ApiError(404, 'not_found', 'gone')) })
  afterEach(() => { clearProjectGone('in'); dismissNotice() })

  it('hides the Project tabs and its inside as soon as its feed says "not found", before the Space has answered', async () => {
    mount('/w/w/projects/in/work')
    expect((await screen.findAllByText('INSIDE')).length).toBeGreaterThan(0)
    expect(document.querySelector('.project-tabs')).not.toBeNull()
    act(() => markProjectGone('in'))
    // The Space still lists it, yet nothing of the inside is shown, so none of its reads is made.
    await waitFor(() => expect(document.querySelector('.project-tabs')).toBeNull())
    expect(screen.queryByText('INSIDE')).toBeNull()
  })

  it('keeps showing a Sprint goal typed and not saved, once its feed says "not found"', async () => {
    noteUnsent(planningScope('in', 's1'), 'body', 'my goal')
    mount('/w/w/projects/in/planning')
    expect((await screen.findAllByText('INSIDE')).length).toBeGreaterThan(0)
    expect(screen.queryByDisplayValue('my goal')).toBeNull()
    act(() => markProjectGone('in'))
    expect(await screen.findByDisplayValue('my goal')).toBeTruthy()
    forgetUnsent()
  })

  it('says once that the Project can no longer be opened when the Space stops listing it, and shows no tabs', async () => {
    const view = renderWithProviders(<><NoticeHost /><Routes><Route path="/w/:workspaceId/projects/:projectId/:view" element={<ProjectsPage />} /></Routes></>, { route: '/w/w/projects/in/work' })
    expect((await screen.findAllByText('INSIDE')).length).toBeGreaterThan(0)
    api.getSpace.mockResolvedValue({ ...space, projects: [] })
    await act(async () => { await view.client.invalidateQueries({ queryKey: ['space'] }) })
    expect(await screen.findByText(/이 프로젝트를 더 이상 열 수 없습니다/)).toBeTruthy()
    expect(document.querySelector('.project-tabs')).toBeNull()
    // Reading the Space again changes nothing: the notice is not repeated.
    await act(async () => { await view.client.invalidateQueries({ queryKey: ['space'] }) })
    expect(screen.getAllByText(/이 프로젝트를 더 이상 열 수 없습니다/)).toHaveLength(1)
  })
})

const star = (targetId: string, position: number) => ({ kind: 'PROJECT', targetId, position, createdAt: '', available: true, title: null, subtitle: null, projectId: null, teamId: null, viewTarget: null, layout: null })
const many = (names: string[], extra: Record<string, unknown> = {}) => ({
  ...space,
  projects: names.map((name, index) => ({ id: `p${index}`, workspaceId: 'w', name, teamIds: [], participating: true, ...extra })),
}) as unknown as Space

describe('My projects and All projects (FEA-117)', () => {
  it('shows starred Projects first, once each, and keeps starred Projects the person is not in out of it', async () => {
    api.getSpace.mockResolvedValue(many(['Alpha', 'Beta', 'Gamma']))
    api.getFavorites.mockResolvedValue([star('p2', 1), star('p0', 2), star('missing', 3)])
    mount('/w/w/projects')
    const favorites = await screen.findByRole('region', { name: /Favorites|즐겨찾기/ })
    expect(within(favorites).getAllByRole('link').map((link) => link.textContent)).toEqual(['Gamma', 'Alpha'])
    expect(screen.getAllByRole('link', { name: /Gamma/ })).toHaveLength(1)
    expect(screen.getByRole('link', { name: /Beta/ })).toBeTruthy()
  })

  it('explains an empty "mine" and leads to All projects when the person is in none', async () => {
    api.getSpace.mockResolvedValue({ ...space, projects: [{ id: 'out', workspaceId: 'w', name: 'Theirs', teamIds: [], participating: false }] } as unknown as Space)
    mount('/w/w/projects')
    expect(await screen.findByText('참여 중인 프로젝트가 없습니다')).toBeTruthy()
    fireEvent.click(screen.getByRole('link', { name: '모든 프로젝트 둘러보기' }))
    expect(await screen.findByRole('link', { name: /Theirs/ })).toBeTruthy()
    expect(screen.getByTestId('where').textContent).toBe('/w/w/projects?browse=all')
  })

  it('searches and filters All projects in the address, with counts, and says when nothing matches', async () => {
    api.getSpace.mockResolvedValue(space)
    mount('/w/w/projects?browse=all')
    await screen.findByRole('link', { name: /Mine/ })
    fireEvent.click(screen.getByRole('button', { name: /미참여/ }))
    expect(screen.getByTestId('where').textContent).toContain('join=out')
    expect(screen.queryByRole('link', { name: /Mine/ })).toBeNull()
    expect(screen.getByRole('link', { name: /Theirs/ }).textContent).toContain('참여 필요')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } })
    // The address follows the box when typing rests or the box loses the focus (X2-02).
    fireEvent.blur(screen.getByRole('searchbox'))
    expect(screen.getByTestId('where').textContent).toContain('q=zzz')
    expect(await screen.findByText('조건에 맞는 프로젝트가 없습니다')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '검색과 필터 지우기' }))
    expect(await screen.findByRole('link', { name: /Mine/ })).toBeTruthy()
  })

  it('leads a person on a Project they are not in back to All projects', async () => {
    mount('/w/w/projects/out')
    fireEvent.click(await screen.findByRole('link', { name: '모든 프로젝트로 돌아가기' }))
    expect(screen.getByTestId('where').textContent).toBe('/w/w/projects?browse=all')
  })
})

describe('Switching Projects from the name (FEA-119)', () => {
  it('has no switcher with one participating Project', async () => {
    mount('/w/w/projects/in')
    await screen.findAllByText('INSIDE')
    expect(screen.getByRole('heading', { level: 1 }).querySelector('button')).toBeNull()
  })

  it('lists only Projects the person is in, finds one by search and keeps the section, dropping everything else', async () => {
    api.getSpace.mockResolvedValue(many(['Alpha', 'Beta', 'Gamma']))
    api.getFavorites.mockResolvedValue([star('p2', 1)])
    mount('/w/w/projects/p0/timeline?mode=calendar&panel=ticket:x')
    const trigger = await screen.findByRole('button', { name: /Alpha/ })
    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: /Alpha/ })
    const names = within(dialog).getAllByRole('link').map((link) => link.textContent)
    // Favorites, then (no recent visits yet besides the current one) the rest; the current one is marked in words.
    expect(names[0]).toContain('Gamma')
    expect(within(dialog).getByRole('link', { name: /Alpha/ }).getAttribute('aria-current')).toBe('true')
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'bet' } })
    expect(within(dialog).queryByRole('link', { name: /Gamma/ })).toBeNull()
    fireEvent.click(within(dialog).getByRole('link', { name: /Beta/ }))
    expect(screen.getByTestId('where').textContent).toBe('/w/w/projects/p1/timeline')
  })

  it('says when nothing matches and offers all Projects', async () => {
    api.getSpace.mockResolvedValue(many(['Alpha', 'Beta']))
    mount('/w/w/projects/p0')
    fireEvent.click(await screen.findByRole('button', { name: /Alpha/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'nope' } })
    expect(within(dialog).getByText(/검색 결과가 없습니다/)).toBeTruthy()
    expect(within(dialog).getByRole('link', { name: '모든 프로젝트 보기' }).getAttribute('href')).toContain('browse=all&q=nope')
  })

  it('remembers real visits on this device and lists them after the favorites', async () => {
    api.getSpace.mockResolvedValue(many(['Alpha', 'Beta', 'Gamma', 'Delta']))
    api.getFavorites.mockResolvedValue([])
    mount('/w/w/projects/p2')
    await screen.findByRole('button', { name: /Gamma/ })
    cleanup()
    mount('/w/w/projects/p0')
    fireEvent.click(await screen.findByRole('button', { name: /Alpha/ }))
    const dialog = await screen.findByRole('dialog')
    const recent = within(dialog).getByRole('region', { name: /최근 방문/ })
    // Newest first: the Project open now, then the one visited before it; the current one is named in words.
    expect(within(recent).getAllByRole('link').map((link) => link.textContent)).toEqual(['Alpha현재', 'Gamma'])
  })
})

const person = (teams: Array<{ id: string; name: string }>) => ({ userId: 'u1', displayName: 'Me', email: 'me@example.test', role: 'MEMBER', state: 'ACTIVE', jobTitle: null, timeZone: null, statusEmoji: null, statusText: null, statusClearAt: null, hasAvatar: false, teams })

describe('Why a Project is closed to me (PR-01)', () => {
  it('names my Team that is linked to the Project without a role, and who can change that', async () => {
    api.getSpace.mockResolvedValue({ ...space, projects: [{ id: 'out', workspaceId: 'w', name: 'Theirs', teamIds: ['t-mob', 't-other'], participating: false }] } as unknown as Space)
    api.listPeople.mockResolvedValue([person([{ id: 't-mob', name: '모바일 개발' }])])
    mount('/w/w/projects/out')
    expect(await screen.findByText('내 팀 모바일 개발이(가) 이 프로젝트에 연결되어 있지만 역할이 없어 참여하지 않은 상태입니다. 프로젝트 관리자가 팀 역할을 주면 열립니다.')).toBeTruthy()
  })

  it('keeps the general sentence when none of my Teams is linked', async () => {
    api.listPeople.mockResolvedValue([person([{ id: 't-mob', name: '모바일 개발' }])])
    mount('/w/w/projects/out')
    expect(await screen.findByText('이 프로젝트에 참여하고 있지 않습니다.')).toBeTruthy()
    expect(screen.queryByText(/내 팀/)).toBeNull()
  })
})

describe('A linked Team without a role, for the admin (PR-02)', () => {
  const admin = { ...space, projects: [{ id: 'in', workspaceId: 'w', name: 'Mine', teamIds: ['t-mob'], participating: true, canManage: true }] } as unknown as Space
  const permissions = (role: string | null) => ({ members: [], viaGroups: [], capabilities: [], recentChanges: [], teams: [{ teamId: 't-mob', name: '모바일 개발', role, memberCount: 4 }] })

  it('says on the Overview that the Team cannot see the Project yet, and leads to the role', async () => {
    api.getSpace.mockResolvedValue(admin)
    api.getProjectPermissions.mockResolvedValue(permissions(null))
    mount('/w/w/projects/in')
    const note = await screen.findByRole('note')
    expect(note.textContent).toContain('모바일 개발(4명)은 연결만 되어 있어 아직 이 프로젝트를 볼 수 없습니다.')
    expect(within(note).getByRole('link', { name: '팀 역할 주기' }).getAttribute('href')).toBe('/w/w/projects/in/settings')
    // Put away for this Project on this device.
    fireEvent.click(within(note).getByRole('button', { name: '알겠습니다' }))
    expect(screen.queryByRole('note')).toBeNull()
    cleanup()
    mount('/w/w/projects/in')
    await screen.findAllByText('INSIDE')
    expect(screen.queryByRole('note')).toBeNull()
    localStorage.removeItem('penfii.teamRoleNote.in')
  })

  it('says nothing once the Team has a role, and asks nothing of someone who is not an admin', async () => {
    api.getSpace.mockResolvedValue(admin)
    api.getProjectPermissions.mockResolvedValue(permissions('EDITOR'))
    mount('/w/w/projects/in')
    await screen.findAllByText('INSIDE')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByRole('note')).toBeNull()
    cleanup()
    api.getSpace.mockResolvedValue(space)
    mount('/w/w/projects/in')
    await screen.findAllByText('INSIDE')
    expect(api.getProjectPermissions).toHaveBeenCalledTimes(1)
  })
})

describe('The Project Overview’s numbers (PFI-212)', () => {
  it('come from the status summary: the Board is not read, and the Space says whether to offer a new Ticket', async () => {
    api.getProjectBoard.mockClear()
    api.getSpace.mockResolvedValue({ ...space, projects: [{ id: 'in', workspaceId: 'w', name: 'Mine', teamIds: [], participating: true, canEdit: true }] })
    mount('/w/w/projects/in')
    expect(await screen.findByText('67%')).toBeTruthy()
    expect(screen.getByText('3')).toBeTruthy()
    expect(screen.getByRole('button', { name: /티켓 만들기/ })).toBeTruthy()
    expect(api.getProjectBoard).not.toHaveBeenCalled()
  })

  it('offers no new Ticket to a viewer', async () => {
    mount('/w/w/projects/in')
    expect(await screen.findByText('67%')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /티켓 만들기/ })).toBeNull()
  })
})

describe('a Project that cannot be opened at this address', () => {
  it.each(['', '/work', '/settings', '/docs'])('says so without a reason, and offers all Projects (%s)', async (tab) => {
    api.getProjectLifecycle.mockRejectedValue(new ApiError(404, 'not_found', 'no such project'))
    mount(`/w/w/projects/nowhere${tab}`)
    expect(await screen.findByText('프로젝트를 찾을 수 없습니다')).toBeTruthy()
    expect(screen.getByText(/이 주소에서 열 수 있는 프로젝트가 없습니다/)).toBeTruthy()
    fireEvent.click(screen.getByRole('link', { name: /모든 프로젝트/ }))
    expect(screen.getByTestId('where').textContent).toBe('/w/w/projects?browse=all')
  })
})
