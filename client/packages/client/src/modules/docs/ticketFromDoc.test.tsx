import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { useQuery } from '@tanstack/react-query'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), me: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import type { DocComment } from '@penfii/contracts'
import { queries } from '../../data/queries'
import { renderWithProviders } from '../../test/renderWithProviders'
import { useTicketFromDoc } from './ticketFromDoc'

const PROJECT = 'p-doc'
const DOC = { id: 'doc-1', title: 'A page', projectId: PROJECT, scopeProjectId: null }
const COMMENT = { id: 'c-1', bodyMd: 'Please renew the licence\n\nbefore Friday' } as DocComment

function Page({ doc = DOC }: { doc?: typeof DOC }) {
  const create = useTicketFromDoc(doc)
  const location = useLocation()
  // Shown once the Space is in the cache, so a test can act after it (not before) without waiting for time to pass.
  const read = useQuery({ ...queries.space('w'), enabled: true })
  return (
    <>
      {read.isSuccess ? <output data-testid="space-read" /> : null}
      <button type="button" onClick={() => void create({ comment: COMMENT })}>from comment</button>
      <button type="button" onClick={() => void create({ selection: 'Some text' })}>from selection</button>
      <output data-testid="search">{location.search}</output>
    </>
  )
}

const project = (extra: object = {}) => ({ id: PROJECT, name: 'Alpha', ticketPrefix: 'AL', teamIds: [], participating: true, canEdit: true, canManage: true, archivedAt: null, ...extra })
const space = (projects: object[]) => ({ projects, channels: [], dms: [], teams: [] })

/** A read that the test answers when it chooses, so the order of the person's click and the answer is controlled. */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function mount(doc = DOC) {
  renderWithProviders(<Routes><Route path="/w/:workspaceId/docs" element={<Page doc={doc} />} /></Routes>, { route: '/w/w/docs?doc=doc-1' })
}

const params = () => new URLSearchParams(screen.getByTestId('search').textContent ?? '')

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u-1' })
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('the create form opened from a Doc (PFI-105)', () => {
  it('goes to the Doc\'s own Project when the person acts before the Space has arrived', async () => {
    const arrival = deferred<ReturnType<typeof space>>()
    api.getSpace.mockReturnValue(arrival.promise)
    mount()
    // The comment menu was pressed while the Space of the workspace was still being read.
    fireEvent.click(screen.getByRole('button', { name: 'from comment' }))
    expect(params().get('panel')).toBeNull()
    arrival.resolve(space([project()]))
    await waitFor(() => expect(params().get('panel')).toBe('ticket-new'))
    expect(params().get('newProject')).toBe(PROJECT)
    expect(params().get('newAssignee')).toBe('u-1')
    expect(params().get('newFromDoc')).toBe('doc-1')
    expect(params().get('newFromComment')).toBe('c-1')
  })

  it('does the same for a selection, and when the person\'s own account arrives last', async () => {
    const arrival = deferred<{ id: string }>()
    api.getSpace.mockResolvedValue(space([project()]))
    api.me.mockReturnValue(arrival.promise)
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'from selection' }))
    arrival.resolve({ id: 'u-1' })
    await waitFor(() => expect(params().get('panel')).toBe('ticket-new'))
    expect(params().get('newProject')).toBe(PROJECT)
    expect(params().get('newAssignee')).toBe('u-1')
  })

  it.each([
    ['a Project the person may only view', { canEdit: false }],
    ['a Project the person does not take part in', { participating: false }],
    ['an archived Project', { archivedAt: '2026-01-01T00:00:00Z' }],
  ])('leaves the Project to be chosen for %s', async (_name, extra) => {
    api.getSpace.mockResolvedValue(space([project(extra)]))
    mount()
    await screen.findByTestId('space-read')
    fireEvent.click(screen.getByRole('button', { name: 'from selection' }))
    await waitFor(() => expect(params().get('panel')).toBe('ticket-new'))
    expect(params().get('newProject')).toBeNull()
  })

  it('still opens the form, with the Project to be chosen, when the Space cannot be read', async () => {
    api.getSpace.mockRejectedValue(new Error('offline'))
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'from selection' }))
    await waitFor(() => expect(params().get('panel')).toBe('ticket-new'))
    expect(params().get('newProject')).toBeNull()
  })
})
