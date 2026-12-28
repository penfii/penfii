import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, fireEvent } from '@testing-library/react'
import { Link, useLocation } from 'react-router'
import { api } from '../../api'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DocComments } from '../docs/DocComments'
import { CommentList } from '../work/CommentsTab'

vi.mock('../../api', () => ({ api: { getDocComments: vi.fn(), getTicketComments: vi.fn(), me: vi.fn(), listPeople: vi.fn() } }))

const at = '2026-12-01T00:00:00Z'
const comment = (id: string) => ({ id, authorId: 'u2', authorName: 'Bo', bodyMd: `text of ${id}`, createdAt: at, updatedAt: at, version: 1, attachments: [] })
const get = vi.mocked(api.getDocComments)
const getTicket = vi.mocked(api.getTicketComments)

beforeEach(() => {
  vi.mocked(api.me).mockResolvedValue({ id: 'u1', displayName: 'Al', email: 'a@x.test' } as never)
  vi.mocked(api.listPeople).mockResolvedValue([])
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { cleanup(); vi.resetAllMocks() })

function Where() {
  const location = useLocation()
  return <output data-testid="search">{location.search}</output>
}

const screens = [
  {
    name: 'a Doc',
    gone: '이 댓글은 삭제되었거나 볼 수 없습니다.',
    element: <DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />,
    answer: (ids: string[]) => get.mockResolvedValue({ items: ids.map(comment), nextCursor: null } as never),
    fail: () => get.mockRejectedValue(new Error('offline')),
    reads: get,
  },
  {
    name: 'a Ticket',
    gone: '이 댓글은 삭제되었거나 볼 수 없습니다.',
    element: <CommentList ticketId="t" workspaceId="w" />,
    answer: (ids: string[]) => getTicket.mockResolvedValue(ids.map(comment) as never),
    fail: () => getTicket.mockRejectedValue(new Error('offline')),
    reads: getTicket,
  },
]

describe.each(screens)('arriving at a comment of $name (PFI-274)', ({ element, gone, answer, fail, reads }) => {
  const show = (target: string) => renderWithProviders(<>{element}<Where /><Link to={`?comment=${target}`}>again</Link></>, { route: `/x?comment=${target}` })
  const item = (id: string) => document.querySelector(`[data-comment-id="${id}"]`)

  it('gives the comment the focus and an outline, drops the parameter, and does it again for the same link', async () => {
    answer(['c1', 'c2'])
    show('c2')
    await waitFor(() => expect(document.activeElement).toBe(item('c2')))
    expect(item('c2')!.hasAttribute('data-linked')).toBe(true)
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe(''))
    ;(document.activeElement as HTMLElement).blur()
    fireEvent.click(screen.getByRole('link', { name: 'again' }))
    await waitFor(() => expect(document.activeElement).toBe(item('c2')))
    expect(screen.queryByText(gone)).toBeNull()
  })

  it('says so when the comment is not there, after reading once more', async () => {
    answer(['c1'])
    show('c9')
    expect((await screen.findByText(gone)).getAttribute('role')).toBe('status')
    expect(reads).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe(''))
    expect(item('c1')).not.toBeNull()
  })

  it('says nothing about a comment while the comments cannot be read', async () => {
    fail()
    show('c9')
    await screen.findByText(/불러오지 못했습니다/)
    expect(screen.queryByText(gone)).toBeNull()
    expect(screen.getByTestId('search').textContent).toBe('?comment=c9')
  })
})
