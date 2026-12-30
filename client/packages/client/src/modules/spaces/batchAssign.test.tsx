import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import type { WorkspacePerson } from '@penfii/contracts'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ me: vi.fn(), listTeamProjects: vi.fn(), listTeamMembers: vi.fn(), addTeamMember: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { BatchAssignDialog } from './BatchAssignDialog'
import { renderWithProviders } from '../../test/renderWithProviders'

const person = (userId: string, displayName: string) => ({ userId, displayName, email: `${userId}@x`, state: 'ACTIVE', role: 'MEMBER', teams: [], jobTitle: null, timeZone: null, statusEmoji: null, statusText: null, statusClearAt: null, hasAvatar: false })
const conflict = () => Promise.reject(new ApiError(409, 'version_conflict', 'version conflict'))

function open(people: ReturnType<typeof person>[]) {
  renderWithProviders(<BatchAssignDialog open workspaceId="w" people={people} teams={[{ id: 't', name: 'Design', description: null, archivedAt: null, departmentId: null }]} onClose={() => undefined} onDone={() => undefined} />, { route: '/' })
}
const row = (name: string) => screen.getByText(name).closest('li') as HTMLElement

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  for (const fn of Object.values(api)) fn.mockReset()
  api.me.mockResolvedValue({ id: 'me' })
  api.listTeamProjects.mockResolvedValue([])
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) { this.removeAttribute('open') }
})
afterEach(cleanup)

const team = (id: string, name: string) => ({ id, name, description: null, archivedAt: null, departmentId: null })
const design = team('t', 'Design')
const sales = team('s', 'Sales')
const audit = team('a', 'Audit')

/** The dialog with a list of Teams the test can read again, as the page does after a run. */
function reloading(first: ReturnType<typeof team>[], people = [person('b', 'Bea')]) {
  let read: (teams: ReturnType<typeof team>[]) => void = () => undefined
  function Page() {
    const [teams, setTeams] = useState(first)
    read = setTeams
    return <BatchAssignDialog open workspaceId="w" people={people} teams={teams} onClose={() => undefined} onDone={() => undefined} />
  }
  renderWithProviders(<Page />, { route: '/' })
  return (teams: ReturnType<typeof team>[]) => act(() => read(teams))
}
const chosen = () => screen.getByLabelText('Team') as HTMLSelectElement

describe('the Team of a run stays the Team (PFI-308)', () => {
  // The two orders: the chosen Team is archived, and nothing was chosen and a new Team sorts first.
  const orders = [
    ['the chosen Team is archived', [design, sales], [sales], false],
    ['a new Team sorts first', [design, sales], [audit, design, sales], true],
  ] as const
  for (const [what, before, after, stillListed] of orders) {
    it(`retries only into it when ${what}`, async () => {
      api.addTeamMember.mockRejectedValue(new ApiError(409, 'other', 'x'))
      const read = reloading([...before])
      fireEvent.click(await screen.findByRole('button', { name: 'Add 1' }))
      const retry = await screen.findByRole('button', { name: 'Retry 1 failed' })
      read([...after])
      expect(chosen().selectedOptions[0]?.textContent).toBe('Design')
      if (!stillListed) {
        expect(screen.queryByRole('button', { name: 'Retry 1 failed' })).toBeNull()
        read([])
        expect(screen.getByText('Bea')).toBeTruthy()
        expect(screen.getByRole('alert')).toBeTruthy()
        return
      }
      fireEvent.click(retry)
      await waitFor(() => expect(api.addTeamMember).toHaveBeenCalledTimes(2))
      expect(api.addTeamMember.mock.calls.map((call) => call[1])).toEqual(['t', 't'])
    })

    it(`changes a role only in it when ${what}`, async () => {
      api.addTeamMember.mockImplementation(conflict)
      api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MANAGER' }])
      const read = reloading([...before])
      fireEvent.click(await screen.findByRole('button', { name: 'Add 1' }))
      const use = await screen.findByRole('button', { name: 'Change to the chosen role: Bea' })
      read([...after])
      if (!stillListed) {
        expect(screen.queryByRole('button', { name: /Change to the chosen role/ })).toBeNull()
        return
      }
      fireEvent.click(use)
      await waitFor(() => expect(api.addTeamMember).toHaveBeenCalledTimes(2))
      expect(api.addTeamMember.mock.calls.map((call) => call[1])).toEqual(['t', 't'])
    })
  }

  it('asks for a new choice when the Team shown first leaves the list before the run', async () => {
    const read = reloading([design, sales])
    await screen.findByRole('button', { name: 'Add 1' })
    read([audit, sales])
    expect(chosen().selectedOptions[0]?.textContent).toBe('Choose a Team')
    expect((screen.getByRole('button', { name: /^Add/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(api.addTeamMember).not.toHaveBeenCalled()
  })

  it('keeps the person in with their role and the button when changing it fails', async () => {
    api.addTeamMember.mockImplementationOnce(conflict).mockRejectedValue(new ApiError(409, 'other', 'x'))
    api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MANAGER' }])
    reloading([design])
    fireEvent.click(await screen.findByRole('button', { name: 'Add 1' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Change to the chosen role: Bea' }))
    expect(await screen.findByText(/The role could not be changed/)).toBeTruthy()
    expect(screen.getByText('Already in the Team; not changed (now: Team manager)')).toBeTruthy()
    expect(screen.queryByText(/Could not add/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Change to the chosen role: Bea' })).toBeTruthy()
  })
})

/** An answer the test gives by hand, after it has closed the dialog. */
function held() {
  let answer: (error?: unknown) => void = () => undefined
  const promise = new Promise<void>((resolve, reject) => { answer = (error) => (error ? reject(error) : resolve()) })
  return { promise, answer: (error?: unknown) => act(async () => { answer(error); await promise.catch(() => undefined) }) }
}

/** The page's part: it opens the dialog for the people selected then, and closes it. */
function reopening() {
  let open: (people: WorkspacePerson[] | null) => void = () => undefined
  const done = vi.fn()
  function Page() {
    const [state, setState] = useState<{ open: boolean; people: WorkspacePerson[] }>({ open: true, people: [person('b', 'Bea')] })
    open = (people) => setState((current) => (people ? { open: true, people } : { ...current, open: false }))
    return <BatchAssignDialog open={state.open} workspaceId="w" people={state.people} teams={[design, sales]} onClose={() => open(null)} onDone={done} />
  }
  renderWithProviders(<Page />, { route: '/' })
  return { done, again: (people: WorkspacePerson[] | null) => act(() => open(people)) }
}
// The footer's button: the title bar has a Close of its own.
const press = (name: string | RegExp) => fireEvent.click(screen.getAllByRole('button', { name }).at(-1)!)
const toSales = async () => {
  await screen.findByRole('button', { name: 'Add 1' })
  fireEvent.change(chosen(), { target: { value: 's' } })
  press('Add 1')
}

describe('a run of a closed dialog does not reach the next opening (PFI-308)', () => {
  it('offers no retry of a failure that came after closing', async () => {
    const first = held()
    api.addTeamMember.mockReturnValueOnce(first.promise)
    const page = reopening()
    await toSales()
    press('Close')
    await first.answer(new ApiError(409, 'other', 'x'))
    page.again([person('b', 'Bea')])
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
    expect(chosen().selectedOptions[0]?.textContent).toBe('Design')
    expect(page.done).not.toHaveBeenCalled()
  })

  it('offers no role change from a refusal that came after closing', async () => {
    const first = held()
    api.addTeamMember.mockReturnValueOnce(first.promise)
    api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MANAGER' }])
    const page = reopening()
    await toSales()
    press('Close')
    await first.answer(new ApiError(409, 'version_conflict', 'x'))
    await waitFor(() => expect(api.listTeamMembers).toHaveBeenCalled())
    page.again([person('b', 'Bea')])
    expect(screen.queryByRole('button', { name: /Change to the chosen role/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Add 1' })).toBeTruthy()
  })

  it('says nothing was added for people chosen after closing', async () => {
    const first = held()
    api.addTeamMember.mockReturnValueOnce(first.promise)
    const page = reopening()
    await toSales()
    press('Close')
    page.again([person('z', 'Zoe')])
    await first.answer()
    expect(screen.queryByText(/Added 1 of 1/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Add 1' })).toBeTruthy()
  })

  it('drops a lowering question left open, and sends nothing for it', async () => {
    api.addTeamMember.mockImplementation(conflict)
    api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MANAGER' }])
    api.me.mockResolvedValue({ id: 'b', locale: 'en' })
    const page = reopening()
    await toSales()
    fireEvent.click(await screen.findByRole('button', { name: 'Change to the chosen role: Bea' }))
    const yes = await screen.findByRole('button', { name: 'Lower role' })
    // Closed by the page: the question's own buttons are the only ones a person could reach.
    page.again(null)
    expect(yes.isConnected).toBe(false)
    page.again([person('b', 'Bea')])
    expect(screen.queryByRole('button', { name: 'Lower role' })).toBeNull()
    expect(api.addTeamMember).toHaveBeenCalledTimes(1)
  })
})

describe('adding several people to a Team (PFI-308)', () => {
  it('keeps the role somebody else gave meanwhile, adds the rest, and retries only the failed', async () => {
    api.addTeamMember.mockImplementation((_w: string, _t: string, userId: string) => (userId === 'b' ? conflict() : userId === 'c' ? Promise.reject(new ApiError(409, 'other', 'x')) : Promise.resolve()))
    api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MANAGER' }])
    open([person('a', 'Ada'), person('b', 'Bea'), person('c', 'Cy'), person('d', 'Dee')])
    fireEvent.click(await screen.findByRole('button', { name: 'Add 4' }))
    expect(await screen.findByText('Added 2 of 4. 1 already in the Team, left unchanged. 1 could not be added.')).toBeTruthy()
    // Every write said "not a member", so none of them could replace a role.
    expect(api.addTeamMember.mock.calls.map((call) => [call[2], call[4]])).toEqual([['a', null], ['b', null], ['c', null], ['d', null]])
    expect(within(row('Bea')).getByText('Already in the Team; not changed (now: Team manager)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry 1 failed' }))
    await waitFor(() => expect(api.addTeamMember).toHaveBeenCalledTimes(5))
    expect(api.addTeamMember.mock.calls[4][2]).toBe('c')
  })

  it('changes to the chosen role only over the role that was shown, and redraws the row when it changed again', async () => {
    api.addTeamMember.mockImplementation(conflict)
    api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MANAGER' }])
    open([person('b', 'Bea')])
    fireEvent.click(await screen.findByRole('button', { name: 'Add 1' }))
    const use = await screen.findByRole('button', { name: 'Change to the chosen role: Bea' })
    // Changed again before the press: the write is refused and the row shows the newer role.
    api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MEMBER' }])
    fireEvent.click(use)
    expect(await screen.findByText('Already in the Team; not changed (now: Member)')).toBeTruthy()
    expect(api.addTeamMember).toHaveBeenLastCalledWith('w', 't', 'b', 'MEMBER', 'MANAGER')
    api.addTeamMember.mockResolvedValue(undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Change to the chosen role: Bea' }))
    await waitFor(() => expect(within(row('Bea')).queryByRole('button')).toBeNull())
    expect(api.addTeamMember).toHaveBeenLastCalledWith('w', 't', 'b', 'MEMBER', 'MEMBER')
  })

  it('asks before the chosen role lowers my own', async () => {
    api.addTeamMember.mockImplementation(conflict)
    api.listTeamMembers.mockResolvedValue([{ userId: 'me', displayName: 'Mina', email: 'm@x', role: 'MANAGER' }])
    open([person('me', 'Mina')])
    fireEvent.click(await screen.findByRole('button', { name: 'Add 1' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Change to the chosen role: Mina' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))
    expect(api.addTeamMember).toHaveBeenCalledTimes(1)
  })

  it('says only that nothing changed when the current role cannot be read', async () => {
    api.addTeamMember.mockImplementation(conflict)
    api.listTeamMembers.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    open([person('b', 'Bea')])
    fireEvent.click(await screen.findByRole('button', { name: 'Add 1' }))
    expect(await screen.findByText('Already in the Team; not changed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Change to the chosen role/ })).toBeNull()
  })
})

describe('what a run says at its end', () => {
  it('says that the connection was lost for a person whose request got no answer', async () => {
    api.addTeamMember.mockRejectedValue(new TypeError('Failed to fetch'))
    open([person('b', 'Bea')])
    fireEvent.click(await screen.findByRole('button', { name: 'Add 1' }))
    expect(await screen.findByText('The connection was lost. They may or may not have been added.')).toBeTruthy()
    expect(screen.getByText(/Not known for 1: the connection was lost/)).toBeTruthy()
  })

  it('ends as added when the unanswered request had arrived', async () => {
    api.addTeamMember.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockImplementation(conflict)
    api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MEMBER' }])
    open([person('b', 'Bea')])
    fireEvent.click(await screen.findByRole('button', { name: 'Add 1' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry 1 failed' }))
    expect(await screen.findByText(/^Added 1 of 1\./)).toBeTruthy()
    expect(screen.queryByText(/Already in the Team/)).toBeNull()
  })

  it('counts a changed role apart from the people added', async () => {
    api.addTeamMember.mockImplementationOnce(conflict).mockResolvedValue(undefined)
    api.listTeamMembers.mockResolvedValue([{ userId: 'b', displayName: 'Bea', email: 'b@x', role: 'MANAGER' }])
    open([person('b', 'Bea'), person('c', 'Cal')])
    fireEvent.click(await screen.findByRole('button', { name: 'Add 2' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Change to the chosen role: Bea' }))
    expect(await screen.findByText(/^Added 1 of 2, changed the role of 1\./)).toBeTruthy()
  })
})
