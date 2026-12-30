import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ createProject: vi.fn(), checkProjectPrefix: vi.fn(), searchDirectory: vi.fn(), getPeople: vi.fn() }))
vi.mock('../api', () => ({ api }))

import { CreateProvider, useCreate } from './create'
import { PersonPicker } from '../modules/spaces/PersonPicker'
import { renderWithProviders } from '../test/renderWithProviders'

// PFI-089 #4 and #8 in a real form: the new Project dialog shows its field states and team choice the common way, sends
// one request however often Create is pressed, and keeps what was typed when the request fails.
function Opener() {
  const open = useCreate()
  return <button type="button" onClick={() => open('project')}>open</button>
}
const space = {
  teams: [{ id: 't1', name: 'Platform', archivedAt: null }, { id: 't2', name: 'Design', archivedAt: null }],
  projects: [], channels: [], dms: [],
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.checkProjectPrefix.mockResolvedValue({ suggestion: 'OPS', prefix: null })
})
afterEach(cleanup)

async function openFilled() {
  renderWithProviders(<CreateProvider workspaceId="w" space={space as never}><Opener /></CreateProvider>, { route: '/' })
  fireEvent.click(screen.getByRole('button', { name: 'open' }))
  const name = await screen.findByRole('textbox', { name: 'Name' })
  fireEvent.change(name, { target: { value: 'Operations' } })
  const submit = screen.getByRole('button', { name: 'Create project' })
  await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false))
  return { name: name as HTMLInputElement, submit }
}

describe('the new Project dialog', () => {
  it('marks the key required, with an example, when the name gives no suggestion (PR-03)', async () => {
    api.checkProjectPrefix.mockResolvedValue({ suggestion: null, prefix: null })
    renderWithProviders(<CreateProvider workspaceId="w" space={space as never}><Opener /></CreateProvider>, { route: '/' })
    fireEvent.click(screen.getByRole('button', { name: 'open' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Name' }), { target: { value: '사내 메신저 리뉴얼' } })
    const key = screen.getByRole('textbox', { name: /Ticket key prefix/ }).closest('.field') as HTMLElement
    await waitFor(() => expect(key.querySelector('.field-state')?.textContent).toBe('Required'))
    expect(key.textContent).toContain('e.g. MSG')
  })

  it('marks the name required, the key automatic and the teams optional, and picks teams from the common list', async () => {
    const { name } = await openFilled()
    expect(name.getAttribute('aria-required')).toBe('true')
    expect(name.closest('.field')?.querySelector('.field-state')?.textContent).toBe('Required')
    expect(screen.getByRole('textbox', { name: /Ticket key prefix/ }).closest('.field')?.querySelector('.field-state')?.textContent).toBe('Filled in automatically')
    const teams = screen.getByRole('listbox', { name: /Teams/ })
    fireEvent.click(within(teams).getByRole('option', { name: /Design/ }))
    let finish: () => void = () => undefined
    api.createProject.mockReturnValue(new Promise((resolve) => { finish = () => resolve({ id: 'p9' }) }))
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith('w', { name: 'Operations', teamIds: ['t2'], ticketPrefix: 'OPS' }))
    finish()
  })

  it('sends one request however often Create is pressed, with the button disabled while it runs', async () => {
    const { submit } = await openFilled()
    let finish: () => void = () => undefined
    api.createProject.mockReturnValue(new Promise((resolve) => { finish = () => resolve({ id: 'p9' }) }))
    fireEvent.click(submit)
    fireEvent.click(submit)
    fireEvent.submit(submit.closest('form')!)
    expect(api.createProject).toHaveBeenCalledTimes(1)
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(true))
    finish()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.createProject).toHaveBeenCalledTimes(1)
  })

  it('says what failed when the server refused it', async () => {
    const { submit } = await openFilled()
    api.createProject.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'Not yours'))
    fireEvent.click(submit)
    expect((await screen.findByRole('alert')).textContent).toMatch(/Not yours/)
  })

  it('keeps the typed name and the chosen teams when the request fails (network), says so, and sends again on the next press', async () => {
    const { name, submit } = await openFilled()
    fireEvent.click(within(screen.getByRole('listbox', { name: /Teams/ })).getByRole('option', { name: /Platform/ }))
    api.createProject.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent.click(submit)
    // A Project has no key: a second press may make a second one, so the list comes first.
    expect((await screen.findByRole('alert')).textContent).toMatch(/we do not know whether it was made\. Look in the list first/)
    expect(name.value).toBe('Operations')
    expect([...document.querySelectorAll('.multi-select-chips li span')].map((chip) => chip.textContent)).toEqual(['Platform'])
    expect((submit as HTMLButtonElement).disabled).toBe(false)
    api.createProject.mockResolvedValueOnce({ id: 'p9' })
    fireEvent.click(submit)
    await waitFor(() => expect(api.createProject).toHaveBeenCalledTimes(2))
    expect(api.createProject.mock.calls[1]).toEqual(api.createProject.mock.calls[0])
  })
})

describe('the person picker when the search fails', () => {
  const mount = () => renderWithProviders(<PersonPicker workspaceId="w" taken={new Set()} label="Add people" onPick={() => undefined} />, { route: '/' })

  it('says the person may not search here when the server refuses it', async () => {
    api.searchDirectory.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    mount()
    fireEvent.change(screen.getByRole('textbox', { name: 'Add people' }), { target: { value: 'mi' } })
    expect((await screen.findByRole('alert')).textContent).toBe('You may not search the people of this workspace here.')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('keeps the typed name after another failure and searches again on Try again', async () => {
    // The empty search before typing answers; the first search for "mi" fails, the second finds Mina.
    let tries = 0
    api.searchDirectory.mockImplementation((_workspace: string, { q }: { q: string }) => {
      if (!q) return Promise.resolve({ results: [] })
      tries += 1
      return tries === 1 ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve({ results: [{ type: 'person', person: { id: 'u1', displayName: 'Mina' } }] })
    })
    mount()
    const input = screen.getByRole('textbox', { name: 'Add people' }) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'mi' } })
    expect((await screen.findByRole('alert')).textContent).toContain('The search did not work.')
    expect(input.value).toBe('mi')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: /Mina/ })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
