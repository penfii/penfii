import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { useLocation, useNavigate } from 'react-router'
import { ApiError } from '@penfii/api-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ search: vi.fn(), getSpace: vi.fn(), getProjectWorkflow: vi.fn(), listFavorites: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { SearchPage } from './SearchPage'
import { renderWithProviders } from '../../test/renderWithProviders'

let go: (delta: number) => void = () => undefined
function Where() {
  const { search } = useLocation()
  const navigate = useNavigate()
  go = (delta) => void navigate(delta)
  return <output data-testid="where">{search}</output>
}
const mount = (route: string) => renderWithProviders(<><SearchPage /><Where /></>, { route, path: '/w/:workspaceId/search' })
const params = () => new URLSearchParams(screen.getByTestId('where').textContent ?? '')
const field = () => screen.getByRole('textbox', { name: /^Words and filters/ }) as HTMLInputElement
const ok = (results: unknown[] = [], nextCursor: string | null = null) => ({ results, nextCursor, status: { ready: true, stale: false, unavailableKinds: [] } })
const ticket = (id: string, extra: Record<string, unknown> = {}) => ({
  kind: 'ticket', id, title: `Ticket ${id}`, subtitle: 'FDS-045 · Pay', snippet: [], archived: false,
  fields: { key: 'FDS-045', statusName: 'Done', statusCategory: 'DONE', ...extra },
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', ticketPrefix: 'PFI', teamIds: [], participating: true }], channels: [], dms: [] })
  api.getProjectWorkflow.mockResolvedValue({ states: [{ id: 's1', name: 'Doing' }] })
  api.listFavorites.mockResolvedValue([])
  api.search.mockResolvedValue(ok())
})
afterEach(cleanup)

describe('PFI-187: what is typed is what is searched', () => {
  it('a chip starts from the text in the field, not from the last search, and writes both at once', async () => {
    mount('/w/w/search?q=old&tab=ticket')
    fireEvent.change(field(), { target: { value: 'fds 045' } })
    fireEvent.click(screen.getByRole('button', { name: 'Assigned to me' }))
    await waitFor(() => expect(params().get('q')).toBe('fds 045 assignee:me'))
    expect(field().value).toBe('fds 045 assignee:me')
    expect(params().get('tab')).toBe('ticket')
    // The field losing focus to the chip commits the text once and the chip adds to it: nothing is replayed from `old`.
    fireEvent.change(field(), { target: { value: 'fds 046 assignee:me' } })
    fireEvent.blur(field())
    fireEvent.click(screen.getByRole('button', { name: 'Has a file' }))
    await waitFor(() => expect(params().get('q')).toBe('fds 046 assignee:me has:file'))
    expect(api.search).not.toHaveBeenCalledWith('w', expect.objectContaining({ q: 'old assignee:me' }))
  })

  it('takes a chip off the text that is typed, and the status choice with it', async () => {
    mount('/w/w/search?q=fds%20045%20status%3Adone')
    fireEvent.change(field(), { target: { value: 'fds 045 status:done from:me' } })
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: '' } })
    await waitFor(() => expect(params().get('q')).toBe('fds 045 from:me'))
  })

  it('Back and Forward restore the text, the kind and the filters of each search', async () => {
    mount('/w/w/search?q=first&tab=ticket')
    fireEvent.change(field(), { target: { value: 'second' } })
    fireEvent.submit(field().closest('form')!)
    await waitFor(() => expect(params().get('q')).toBe('second'))
    fireEvent.click(screen.getByRole('button', { name: 'Has a file' }))
    await waitFor(() => expect(params().get('q')).toBe('second has:file'))
    act(() => go(-1))
    await waitFor(() => expect(params().get('q')).toBe('second'))
    expect(field().value).toBe('second')
    act(() => go(-1))
    await waitFor(() => expect(field().value).toBe('first'))
    expect(params().get('tab')).toBe('ticket')
    act(() => go(1))
    await waitFor(() => expect(field().value).toBe('second'))
  })

  it('a new search starts at the first page and the older answer is not shown', async () => {
    let finishFirst: (value: unknown) => void = () => undefined
    api.search.mockImplementation((_w: string, query: { q: string }) =>
      query.q === 'first' ? new Promise((resolve) => (finishFirst = resolve)) : Promise.resolve(ok([ticket('b')])),
    )
    mount('/w/w/search?q=first')
    fireEvent.change(field(), { target: { value: 'second' } })
    fireEvent.submit(field().closest('form')!)
    expect(await screen.findByText('Ticket b')).toBeTruthy()
    await act(async () => finishFirst(ok([ticket('a')])))
    expect(screen.queryByText('Ticket a')).toBeNull()
    expect(api.search).toHaveBeenLastCalledWith('w', expect.objectContaining({ q: 'second', cursor: undefined }))
  })
})

describe('PFI-187: reset the filters, clear the search, search everywhere', () => {
  const route = '/w/w/search?q=' + encodeURIComponent('FDS 045 "status:done" status:done project:PFI') + '&tab=ticket&state=s1&archived=1'

  it('Reset filters removes the filter words, the Project state and the archived choice, and keeps the words and the kind', async () => {
    mount(route)
    fireEvent.click(await screen.findByRole('button', { name: 'Reset filters' }))
    await waitFor(() => expect(params().get('state')).toBeNull())
    expect(params().get('q')).toBe('FDS 045 "status:done"')
    expect(params().get('archived')).toBeNull()
    expect(params().get('tab')).toBe('ticket')
    expect(field().value).toBe('FDS 045 "status:done"')
    expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull()
  })

  it('Clear search removes the words and keeps the filters, the state, the archived choice and the kind', async () => {
    mount(route)
    fireEvent.click(await screen.findByRole('button', { name: 'Clear search' }))
    await waitFor(() => expect(params().get('q')).toBe('status:done project:PFI'))
    expect(params().get('state')).toBe('s1')
    expect(params().get('archived')).toBe('1')
    expect(params().get('tab')).toBe('ticket')
  })

  it('Search everything clears only the kind', async () => {
    mount(route)
    fireEvent.click(await screen.findByRole('button', { name: 'Search everything' }))
    await waitFor(() => expect(params().get('tab')).toBe('all'))
    expect(params().get('q')).toBe('FDS 045 "status:done" status:done project:PFI')
    expect(params().get('state')).toBe('s1')
    expect(params().get('archived')).toBe('1')
  })

  it('the reset is offered only when there is something to reset or clear', async () => {
    mount('/w/w/search?q=' + encodeURIComponent('FDS 045'))
    await screen.findByText('No results.')
    expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Clear search' })).toBeTruthy()
  })
})

describe('PFI-187: a failed search keeps the query and offers the way on', () => {
  it('a server failure is tried again with the same text and filters', async () => {
    api.search.mockRejectedValueOnce(new ApiError(500, 'internal', 'boom')).mockResolvedValue(ok([ticket('a')]))
    mount('/w/w/search?q=fds%20045%20status%3Adone')
    expect(await screen.findByText(/Could not finish the search/)).toBeTruthy()
    expect(field().value).toBe('fds 045 status:done')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ticket a')).toBeTruthy()
    expect(api.search).toHaveBeenLastCalledWith('w', expect.objectContaining({ q: 'fds 045 status:done' }))
  })

  it('a wrong filter is edited in place, with the rest of the text kept', async () => {
    api.search.mockRejectedValue(new ApiError(400, 'invalid_status', 'bad', { token: 'status:finished' }))
    mount('/w/w/search?q=fds%20status%3Afinished%20045')
    fireEvent.click(await screen.findByRole('button', { name: 'Edit filter' }))
    const input = field()
    expect(document.activeElement).toBe(input)
    expect(input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)).toBe('status:finished')
    expect(input.value).toBe('fds status:finished 045')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('a failed next page keeps the results shown and retries only that page', async () => {
    api.search.mockResolvedValueOnce(ok([ticket('a')], 'c1')).mockRejectedValueOnce(new ApiError(500, 'internal', 'boom')).mockResolvedValue(ok([ticket('b')]))
    mount('/w/w/search?q=fds')
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Could not load more results')).toBeTruthy()
    expect(screen.getByText('Ticket a')).toBeTruthy()
    expect(screen.queryByText(/Could not finish the search/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Ticket b')).toBeTruthy()
    expect(screen.getByText('Ticket a')).toBeTruthy()
  })
})

describe('PFI-187: a Ticket found by an earlier number says so', () => {
  it('shows the number that matched, and nothing for a current number', async () => {
    api.search.mockResolvedValue(ok([ticket('a', { matchedKey: 'FDS-019' }), ticket('b')]))
    mount('/w/w/search?q=fds%20019')
    expect(await screen.findByText('Matched its previous number FDS-019.')).toBeTruthy()
    expect(screen.getAllByText(/Matched its previous number/)).toHaveLength(1)
  })
})

describe('a query longer than the API takes', () => {
  it.each([['all', 200], ['person', 200], ['ticket', 512]])('cannot be typed into the box (%s)', (tab, limit) => {
    mount(`/w/w/search?tab=${tab}`)
    expect(field().maxLength).toBe(limit)
  })

  it('is said to be too long when the address carries it, and is not sent', async () => {
    mount(`/w/w/search?q=${'x'.repeat(201)}`)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('The query is too long.')
    expect(api.search).not.toHaveBeenCalled()
  })
})
