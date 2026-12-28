import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ updateTeam: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ShortMarkdownEdit } from './ShortEdit'
import { TeamInfoForm } from '../spaces/TeamInfoForm'
import { I18nProvider } from '../../i18n/I18nProvider'
import { forgetUnsent, planningScope, unsentTextsUnder } from '../../app/unsent'

// PFI-106: a changed short field follows the existing draft-protection contract (the ticket description's): leaving the page by a
// link, Back or another route asks first; "keep editing" keeps the text, "discard" leaves; an unchanged field never asks.

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function mount(page: React.ReactNode) {
  const router = createMemoryRouter([
    { path: '/here', element: page },
    { path: '/elsewhere', element: <p>another page</p> },
  ], { initialEntries: ['/here'] })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><RouterProvider router={router} /></I18nProvider>
    </QueryClientProvider>,
  )
  return router
}

async function editor() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
    if (!found) throw new Error('editor not loaded')
    return found
  })
}

const team = (description: string | null) => ({ id: 't1', workspaceId: 'w', name: 'Platform', archivedAt: null, description, departmentId: null })

const shortEdit = <ShortMarkdownEdit value="Old goal" label="Goal" canEdit maxChars={500} save={vi.fn().mockResolvedValue(undefined)} errorText={() => 'x'} />
const teamForm = <TeamInfoForm workspaceId="w" team={team('Old')} />

describe.each([
  ['ShortMarkdownEdit', shortEdit, async (): Promise<void> => { fireEvent.click(await screen.findByRole('button', { name: 'Edit' })) }],
  ['TeamInfoForm', teamForm, async (): Promise<void> => undefined],
] as const)('%s keeps a changed text from being lost silently', (_name, page, open) => {
  it('asks before another route, keeps the text on "Keep editing" and leaves on "Discard"', async () => {
    const router = mount(page)
    await open()
    fireEvent.input(await editor(), { target: { value: 'Changed text' } })
    await act(() => router.navigate('/elsewhere'))
    expect(router.state.location.pathname).toBe('/here')
    await screen.findByRole('dialog', { name: 'Leave without saving?' })
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Leave without saving?' })).toBeNull())
    expect((await editor()).value).toBe('Changed text')
    await act(() => router.navigate('/elsewhere'))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'))
    // Answering the question is not saving the form it sits in.
    expect(api.updateTeam).not.toHaveBeenCalled()
  })

  it('does not ask while the text is unchanged', async () => {
    const router = mount(page)
    await open()
    await editor()
    await act(() => router.navigate('/elsewhere'))
    expect(router.state.location.pathname).toBe('/elsewhere')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('has the browser ask before a reload while the text is changed, and not otherwise', async () => {
    mount(page)
    await open()
    const box = await editor()
    const reload = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(reload()).toBe(false)
    fireEvent.input(box, { target: { value: 'Changed text' } })
    await waitFor(() => expect(reload()).toBe(true))
  })
})

// The note that the screen replacing a closed Project shows (PFI-241): what the person gave up must not come back there.
describe('the kept note of a changed short text', () => {
  afterEach(forgetUnsent)

  const goal = (id: string) => <ShortMarkdownEdit value="Old goal" label={id} editLabel={`Edit ${id}`} canEdit maxChars={500} save={vi.fn()} errorText={() => 'x'} unsent={{ scope: planningScope('p', id), part: 'body' }} />
  const noted = () => unsentTextsUnder(planningScope('p', '')).map((entry) => entry.text).sort()

  async function change(...ids: string[]) {
    for (const id of ids) fireEvent.click(await screen.findByRole('button', { name: `Edit ${id}` }))
    const boxes = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLTextAreaElement>('textarea.md-textarea')]
      expect(found).toHaveLength(ids.length)
      return found
    })
    boxes.forEach((box, index) => fireEvent.input(box, { target: { value: `Changed ${String(index)}` } }))
    await waitFor(() => expect(noted()).toHaveLength(ids.length))
  }

  it.each([[['s1']], [['s1', 's2']]])('is dropped when the person answers the leave question with "Discard" (%s)', async (ids) => {
    const router = mount(<>{ids.map((id) => <div key={id}>{goal(id)}</div>)}</>)
    await change(...ids)
    await act(() => router.navigate('/elsewhere'))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'))
    expect(noted()).toEqual([])
  })

  it('stays after "Keep editing", and when the box goes away without a question', async () => {
    const router = mount(goal('s1'))
    await change('s1')
    await act(() => router.navigate('/elsewhere'))
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }))
    // The Project closes: another screen takes this one's place, and nobody is asked.
    cleanup()
    expect(noted()).toEqual(['Changed 0'])
  })
})
