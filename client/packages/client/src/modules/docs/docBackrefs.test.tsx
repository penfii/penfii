import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getDocReferences: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { DocBackrefs } from './DocBackrefs'
import { renderWithProviders } from '../../test/renderWithProviders'

type Item = { sourceKind: 'DOC' | 'TICKET'; sourceId: string; title: string; key?: string; context: { projectId?: string | null }; updatedAt: string }
const doc = (i: number): Item => ({ sourceKind: 'DOC', sourceId: `d${i}`, title: `Doc ${i}`, context: { projectId: null }, updatedAt: '2026-12-01T00:00:00Z' })
const ticket = (i: number): Item => ({ sourceKind: 'TICKET', sourceId: `t${i}`, title: `Ticket ${i}`, key: `PFI-${i}`, context: { projectId: 'p1' }, updatedAt: '2026-12-01T00:00:00Z' })
const page = (items: Item[], count = items.length, nextCursor: string | null = null) => ({ items, nextCursor, count })

/** Answers each group (`kind`) with its own page. */
function answer(docs: ReturnType<typeof page> | Error, tickets: ReturnType<typeof page> | Error) {
  api.getDocReferences.mockImplementation((_id: string, kind: string, cursor?: string) => {
    const value = kind === 'DOC' ? docs : tickets
    if (value instanceof Error) return Promise.reject(value)
    if (cursor) return Promise.resolve(page(Array.from({ length: 2 }, (_, i) => (kind === 'DOC' ? doc(10 + i) : ticket(10 + i))), value.count))
    return Promise.resolve(value)
  })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getDocReferences.mockReset()
})
afterEach(cleanup)

const mount = () => renderWithProviders(<DocBackrefs docId="target" workspaceId="w" />, { route: '/w/w/docs?doc=target', path: '/w/:workspaceId/docs' })
const group = (kind: string) => document.querySelector(`[data-group="${kind}"]`) as HTMLElement

describe('Backreferences in the info panel', () => {
  it('draws nothing when no Doc and no Ticket points at the page', async () => {
    answer(page([]), page([]))
    const { container } = mount()
    await waitFor(() => expect(api.getDocReferences).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(container.querySelector('.doc-backrefs')).toBeNull())
  })

  it('shows one Doc with its title and hides the empty Ticket group', async () => {
    answer(page([doc(1)]), page([]))
    mount()
    expect(await screen.findByText('Doc 1')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Doc 1/ }).getAttribute('href')).toBe('/w/w/docs?doc=d1')
    expect(group('TICKET')).toBeNull()
    expect(screen.queryByRole('button', { name: 'View all' })).toBeNull()
  })

  it('opens the Docs group and folds the Tickets group by default, with the counts', async () => {
    answer(page([doc(1), doc(2)]), page([ticket(1)]))
    mount()
    expect(await screen.findByText('Doc 1')).toBeTruthy()
    const tickets = await waitFor(() => { const g = group('TICKET'); expect(g).toBeTruthy(); return g })
    const head = within(tickets).getByRole('button', { name: /Tickets/ })
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(within(tickets).queryByText('Ticket 1')).toBeNull()
    expect(within(head).getByText('1')).toBeTruthy()
    expect(within(within(group('DOC')).getByRole('button', { name: /Docs/ })).getByText('2')).toBeTruthy()
    fireEvent.click(head)
    const link = within(tickets).getByRole('link', { name: /PFI-1.*Ticket 1/ })
    expect(link.getAttribute('href')).toBe('/w/w/projects/p1/work?panel=ticket:t1')
  })

  it('shows three and "View all" for exactly three plus one, then the rest', async () => {
    answer(page([doc(1), doc(2), doc(3), doc(4)]), page([]))
    mount()
    expect(await screen.findByText('Doc 3')).toBeTruthy()
    expect(screen.queryByText('Doc 4')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'View all' }))
    expect(screen.getByText('Doc 4')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }))
    expect(screen.queryByText('Doc 4')).toBeNull()
  })

  it('shows no "View all" for exactly three', async () => {
    answer(page([doc(1), doc(2), doc(3)]), page([]))
    mount()
    expect(await screen.findByText('Doc 3')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'View all' })).toBeNull()
  })

  it('pages many sources: the count is the total and more is fetched on request', async () => {
    answer(page([doc(1), doc(2), doc(3), doc(4)], 120, 'next'), page([]))
    mount()
    expect(await screen.findByText('120')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'View all' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
    expect(await screen.findByText('Doc 11')).toBeTruthy()
    expect(api.getDocReferences).toHaveBeenCalledWith('target', 'DOC', 'next')
  })

  it('says it is loading and never reads a failure as "no references"', async () => {
    answer(page([doc(1)]), new Error('boom'))
    mount()
    expect(await screen.findByText('Doc 1')).toBeTruthy()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Tickets')
    expect(screen.queryByText(/Nothing references/)).toBeNull()
    answer(page([doc(1)]), page([ticket(1)]))
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(group('TICKET')?.querySelector('.backref-head')).toBeTruthy())
  })

  it('keeps the section when both groups fail: it is not an empty page', async () => {
    answer(new Error('a'), new Error('b'))
    mount()
    expect((await screen.findAllByRole('alert')).length).toBe(2)
  })

  it('shows a loading line while a group is unanswered', () => {
    api.getDocReferences.mockReturnValue(new Promise(() => undefined))
    mount()
    expect(screen.getAllByRole('status').length).toBe(2)
  })
})
