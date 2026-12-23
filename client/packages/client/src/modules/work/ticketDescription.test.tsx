import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ticket } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  me: vi.fn(),
  referenceCandidates: vi.fn(),
  getDocTemplates: vi.fn(),
  createFile: vi.fn(),
  deleteFile: vi.fn(),
  attachTicketFile: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DescriptionSection } from './TicketPanel'
import { renderWithProviders } from '../../test/renderWithProviders'
import { forgetUnsent, unsentTexts } from '../../app/unsent'

const ticket = (descriptionMd: string) => ({ id: 't1', workspaceId: 'w1', revisionNo: 4, descriptionMd } as unknown as Ticket)

function view(descriptionMd: string, save = vi.fn().mockResolvedValue(true), canEdit = true) {
  renderWithProviders(<DescriptionSection ticket={ticket(descriptionMd)} canEdit={canEdit} busy={false} save={save} conflict={null} clearConflict={() => undefined} />)
  return save
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.com' })
  api.getDocTemplates.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Ticket description in Markdown', () => {
  it('shows the Markdown rendered, not as source', async () => {
    view('# Plan\n\nsome **bold** text')
    expect(await screen.findByRole('heading', { name: 'Plan' })).toBeTruthy()
    expect(screen.getByText('bold').tagName).toBe('STRONG')
  })

  it('puts Edit on the line of the heading, not on a line of its own above the text', async () => {
    view('some text')
    const heading = await screen.findByRole('heading', { name: 'Description', level: 3 })
    const edit = screen.getByRole('button', { name: 'Edit description' })
    // One row holds both: the heading's parent is the row the button sits in.
    expect(heading.parentElement).toBe(edit.parentElement?.closest('.ticket-section-head'))
  })

  it('saves the edited Markdown on Ctrl+Enter against the revision it was opened at', async () => {
    const save = view('before')
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' })
    expect(box.value).toBe('before')
    fireEvent.change(box, { target: { value: '- one\n- two' } })
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(save).toHaveBeenCalledWith({ descriptionMd: '- one\n- two' }, 4))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Description' })).toBeNull())
  })

  it('writes nothing when the text did not change, and offers no Edit to someone who may not edit', async () => {
    const save = view('same')
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    const box = await screen.findByRole('textbox', { name: 'Description' })
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Description' })).toBeNull())
    expect(save).not.toHaveBeenCalled()
    cleanup()
    view('same', vi.fn(), false)
    expect(screen.queryByRole('button', { name: 'Edit description' })).toBeNull()
  })

  it('says next to Save that a failed file is what stops it, until the file is removed', async () => {
    api.createFile.mockRejectedValue(new Error('offline'))
    view('before')
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    const box = await screen.findByRole('textbox', { name: 'Description' })
    fireEvent.change(box, { target: { value: 'changed' } })
    fireEvent.drop(box, { dataTransfer: { files: [new File(['x'], 'a.txt')], types: ['Files'] } })
    expect(await screen.findByText('To save, retry or remove the files that failed to upload.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Remove file: a.txt' }))
    await waitFor(() => expect(screen.queryByText('To save, retry or remove the files that failed to upload.')).toBeNull())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('asks before throwing a changed text away with Escape', async () => {
    const save = view('before')
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    const box = await screen.findByRole('textbox', { name: 'Description' })
    fireEvent.change(box, { target: { value: 'changed' } })
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(await screen.findByRole('dialog')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /keep/i }))
    expect((screen.getByRole('textbox', { name: 'Description' }) as HTMLTextAreaElement).value).toBe('changed')
    expect(save).not.toHaveBeenCalled()
  })
})

describe('Leaving a changed description through the history (PFI-049)', () => {
  const board = '/w/w/projects/p/work'
  const panel = `${board}?panel=ticket%3At1`

  /** The description inside a data router, opened from the Board: one Back leaves the panel. */
  function routed() {
    const router = createMemoryRouter([{ path: '/w/:workspaceId/projects/:projectId/work', element: <DescriptionSection ticket={ticket('before')} canEdit busy={false} save={vi.fn()} conflict={null} clearConflict={() => undefined} /> }], { initialEntries: [board, panel], initialIndex: 1 })
    renderWithProviders(<RouterProvider router={router} />)
    return router
  }
  const where = (router: ReturnType<typeof routed>) => `${router.state.location.pathname}${router.state.location.search}`

  async function edit(value: string) {
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' })
    fireEvent.change(box, { target: { value } })
    return box
  }

  it('asks on Back; Keep editing keeps the panel address and the draft, Discard goes back', async () => {
    const router = routed()
    const box = await edit('changed')
    void router.navigate(-1)
    const question = await screen.findByRole('dialog', { name: 'Leave the description?' })
    expect(where(router)).toBe(panel)
    fireEvent.click(within(question).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Leave the description?' })).toBeNull())
    expect(where(router)).toBe(panel)
    expect(box.value).toBe('changed')
    void router.navigate(-1)
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Leave the description?' })).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(where(router)).toBe(board))
  })

  it('asks before an in-app navigation that closes or changes the panel, not before one that keeps it', async () => {
    const router = routed()
    await edit('changed')
    void router.navigate(`${board}?panel=ticket%3At1&tab=comments`)
    await waitFor(() => expect(router.state.location.search).toContain('tab=comments'))
    expect(screen.queryByRole('dialog', { name: 'Leave the description?' })).toBeNull()
    void router.navigate(`${board}?panel=ticket%3At2`)
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Leave the description?' })).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(router.state.location.search).toContain('ticket%3At1')
  })

  it('drops the note of the text with "Discard", so it does not come back on the screen of a closed Ticket', async () => {
    forgetUnsent()
    const router = routed()
    await edit('changed')
    await waitFor(() => expect(unsentTexts('ticket:t1')).toHaveLength(1))
    void router.navigate(-1)
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Leave the description?' })).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(where(router)).toBe(board))
    expect(unsentTexts('ticket:t1')).toEqual([])
  })

  it('lets Back through at once when the text is unchanged', async () => {
    const router = routed()
    await edit('before')
    void router.navigate(-1)
    await waitFor(() => expect(where(router)).toBe(board))
    expect(screen.queryByRole('dialog', { name: 'Leave the description?' })).toBeNull()
  })
})
