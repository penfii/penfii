import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ updateTeam: vi.fn(), updateChannel: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import ChannelDescription from './ChannelDescription'
import { TeamInfoForm } from './TeamInfoForm'
import { I18nProvider } from '../../i18n/I18nProvider'
import { en } from '../../i18n/messages.en'

// PFI-239: a settings save says what it was filled from, and a save somebody else overtook keeps what was typed.

const team = (name: string, description: string | null) => ({ id: 't1', workspaceId: 'w', name, archivedAt: null, description, departmentId: null })
const channel = (description: string) => ({ id: 'c1', workspaceId: 'w', name: 'ops', description, visibility: 'PUBLIC' }) as never
const taken = () => new ApiError(409, 'version_conflict', 'version conflict')

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

/** The screen with what the server holds now; calling the result again is the list read once more. */
function mount(page: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapped = (next: React.ReactNode) => <QueryClientProvider client={client}><I18nProvider>{next}</I18nProvider></QueryClientProvider>
  const view = render(wrapped(page))
  return (next: React.ReactNode) => act(() => view.rerender(wrapped(next)))
}

async function editor() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
    if (!found) throw new Error('editor not loaded')
    return found
  })
}

const nameBox = () => screen.getByRole('textbox', { name: 'Team name' }) as HTMLInputElement
const save = () => screen.getByRole('button', { name: /^Save/ }) as HTMLButtonElement

describe('the Team form', () => {
  it('follows what was not touched and sends only what was, with the value it was filled from', async () => {
    api.updateTeam.mockResolvedValue(undefined)
    const read = mount(<TeamInfoForm workspaceId="w" team={team('Platform', 'old')} />)
    fireEvent.change(nameBox(), { target: { value: 'Core' } })
    await read(<TeamInfoForm workspaceId="w" team={team('Platform', 'theirs')} />)
    expect((await editor()).value).toBe('theirs')
    fireEvent.click(save())
    await waitFor(() => expect(api.updateTeam).toHaveBeenCalledWith('w', 't1', { name: 'Core', expected: { name: 'Platform' } }))
  })

  it.each(['Use latest value', 'Keep my input'])('keeps the input, shows both values and waits for "%s"', async (answer) => {
    api.updateTeam.mockRejectedValueOnce(taken()).mockResolvedValue(undefined)
    const read = mount(<TeamInfoForm workspaceId="w" team={team('Platform', null)} />)
    fireEvent.change(nameBox(), { target: { value: 'Core' } })
    // Renamed by somebody else; the list has not been read again when the save goes.
    fireEvent.click(save())
    await waitFor(() => expect(api.updateTeam).toHaveBeenCalledTimes(1))
    await read(<TeamInfoForm workspaceId="w" team={team('Infra', null)} />)
    const note = await screen.findByRole('group', { name: /differs|elsewhere/i })
    expect(within(note).getByText('Core')).toBeTruthy()
    expect(within(note).getByText('Infra')).toBeTruthy()
    expect(nameBox().value).toBe('Core')
    expect(save().disabled).toBe(true)
    expect(nameBox().closest('.field')?.nextElementSibling).toBe(note)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not saved. Something changed elsewhere.'))
    fireEvent.click(within(note).getByRole('button', { name: answer }))
    expect(document.activeElement).toBe(nameBox())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('group')).toBeNull()
    if (answer === 'Use latest value') {
      expect(nameBox().value).toBe('Infra')
      expect(save().disabled).toBe(true)
    } else {
      fireEvent.click(save())
      await waitFor(() => expect(api.updateTeam).toHaveBeenLastCalledWith('w', 't1', { name: 'Core', expected: { name: 'Infra' } }))
    }
  })
})

describe('typing while the save is on its way', () => {
  it('stays in the box, counts as not saved and can be saved next', async () => {
    let answer: () => void = () => undefined
    api.updateTeam.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve })).mockResolvedValue(undefined)
    mount(<TeamInfoForm workspaceId="w" team={team('Platform', null)} />)
    fireEvent.change(nameBox(), { target: { value: 'A' } })
    fireEvent.click(save())
    await waitFor(() => expect(api.updateTeam).toHaveBeenCalledTimes(1))
    fireEvent.change(nameBox(), { target: { value: 'AB' } })
    await act(async () => answer())
    expect(nameBox().value).toBe('AB')
    expect(screen.queryByText('Saved.')).toBeNull()
    fireEvent.click(save())
    await waitFor(() => expect(api.updateTeam).toHaveBeenLastCalledWith('w', 't1', { name: 'AB', expected: { name: 'A' } }))
  })
})

describe('a channel description', () => {
  async function overtaken() {
    api.updateChannel.mockRejectedValueOnce(taken()).mockResolvedValue(undefined)
    const changed = vi.fn()
    let read: (next: React.ReactNode) => Promise<void> | void = () => undefined
    const page = (stored: string) => (
      <ChannelDescription channel={channel(stored)} canEdit onChanged={changed} reread={async () => { await read(page('theirs')) }} />
    )
    read = mount(page('old'))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    fireEvent.input(await editor(), { target: { value: 'mine' } })
    fireEvent.click(save())
    await screen.findByText('Someone else saved first. What you wrote is still here.')
    expect(api.updateChannel).toHaveBeenCalledWith('c1', { description: 'mine', expected: { description: 'old' } })
    expect((await editor()).value).toBe('mine')
    expect(screen.getByText('theirs')).toBeTruthy()
    expect(save().disabled).toBe(true)
  }

  it('keeps what was written, and saves it over the latest only after the person says so', async () => {
    await overtaken()
    fireEvent.click(screen.getByRole('button', { name: 'Keep my input' }))
    fireEvent.click(save())
    await waitFor(() => expect(api.updateChannel).toHaveBeenLastCalledWith('c1', { description: 'mine', expected: { description: 'theirs' } }))
  })

  it('discards what was written only when asked once more', async () => {
    await overtaken()
    fireEvent.click(screen.getByRole('button', { name: /^Discard my change/ }))
    expect((await editor()).value).toBe('mine')
    fireEvent.click(screen.getByRole('button', { name: /^Discard my changes and/ }))
    await waitFor(() => expect(document.querySelector('textarea.md-textarea')).toBeNull())
    expect(api.updateChannel).toHaveBeenCalledTimes(1)
  })
})

describe('a refused save with nothing new to show (PFI-239 review)', () => {
  const failed = en['error.generic']

  it('says the save failed, keeps the input, and gives way to the comparison when a later read brings the other value', async () => {
    api.updateTeam.mockRejectedValue(taken())
    const read = mount(<TeamInfoForm workspaceId="w" team={team('Platform', null)} />)
    fireEvent.change(nameBox(), { target: { value: 'Core' } })
    // The read after the refusal failed or is still old: the Team handed to the form has not moved.
    fireEvent.click(save())
    expect((await screen.findByRole('alert')).textContent).toBe(failed)
    expect(nameBox().value).toBe('Core')
    expect(save().disabled).toBe(false)
    await read(<TeamInfoForm workspaceId="w" team={team('Infra', null)} />)
    expect(screen.queryByText(failed)).toBeNull()
    expect(screen.getByRole('group', { name: /differs|elsewhere/i })).toBeTruthy()
  })

  it('takes the message off when the retry goes through', async () => {
    api.updateTeam.mockRejectedValueOnce(taken()).mockResolvedValue(undefined)
    mount(<TeamInfoForm workspaceId="w" team={team('Platform', null)} />)
    fireEvent.change(nameBox(), { target: { value: 'Core' } })
    fireEvent.click(save())
    await screen.findByText(failed)
    fireEvent.click(save())
    await screen.findByText('Saved.')
    expect(screen.queryByText(failed)).toBeNull()
  })
})
