import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ShortMarkdownEdit } from './ShortEdit'
import { renderWithProviders } from '../../test/renderWithProviders'
import { keepEdit, keptEditBase } from '../../app/keptEdit'
import { keptDrafts } from '../../app/keptDrafts'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => { cleanup(); localStorage.clear() })

const base = keptEditBase('u1', 'sprint-goal', 's1')

function mount(value: string, version: number | null = 1, userBase = base) {
  const save = vi.fn().mockResolvedValue(undefined)
  renderWithProviders(<ShortMarkdownEdit value={value} version={version ?? undefined} label="Goal" canEdit maxChars={500} save={save} errorText={() => 'Could not save.'} kept={{ base: userBase, part: 'goal' }} />)
  return save
}

const box = () => waitFor(() => {
  const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
  if (!found) throw new Error('editor not loaded')
  return found
})

/** Types into the box and leaves without saving or cancelling, as a session that ends does. */
async function typeAndVanish(value: string, typed: string, version: number | null = 1) {
  mount(value, version)
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  fireEvent.input(await box(), { target: { value: typed } })
  cleanup()
}

const resume = async () => fireEvent.click(await screen.findByRole('button', { name: 'Continue editing' }))
const offer = () => screen.queryByRole('group', { name: 'You have an edit that was not saved' })

describe('a short text kept in this browser (UI-4 P-2)', () => {
  it('comes back with the version it started from, though someone saved meanwhile, and is gone once saved', async () => {
    await typeAndVanish('old', 'mine')
    expect(keptDrafts().fields).toBe(1)
    const save = mount('theirs', 2)
    await resume()
    expect((await box()).value).toBe('mine')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('mine', 1, 'old'))
    await waitFor(() => expect(offer()).toBeNull())
    expect(keptDrafts().fields).toBe(0)
  })

  it('without a version, is saved against the text it started from', async () => {
    await typeAndVanish('old', 'mine', null)
    const save = mount('theirs', null)
    await resume()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('mine', 0, 'old'))
  })

  it('is not offered when it is what is stored, nor to another person, and Cancel edit drops it', async () => {
    await typeAndVanish('old', 'mine')
    mount('mine', 2)
    await screen.findByRole('button', { name: 'Edit' })
    expect(offer()).toBeNull()
    cleanup()
    mount('old', 1, keptEditBase('u2', 'sprint-goal', 's1'))
    await screen.findByRole('button', { name: 'Edit' })
    expect(offer()).toBeNull()
    cleanup()
    mount('old')
    await resume()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy())
    expect(offer()).toBeNull()
    expect(keptDrafts().fields).toBe(0)
  })

  it('what is typed in a later box stays, though the save of the text it started with answers afterwards', async () => {
    let answer: () => void = () => undefined
    const first = mount('old')
    first.mockReturnValue(new Promise<void>((resolve) => { answer = resolve }))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.input(await box(), { target: { value: 'sent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(first).toHaveBeenCalled())
    cleanup() // the panel is closed while the save is on its way, and opened again
    mount('old')
    await resume()
    fireEvent.input(await box(), { target: { value: 'sent, and more' } })
    await act(async () => { answer() })
    cleanup()
    mount('sent', 2)
    await resume()
    expect((await box()).value).toBe('sent, and more')
  })

  it('goes when the latest is taken over mine in a conflict', async () => {
    const save = vi.fn().mockResolvedValue('conflict')
    renderWithProviders(<ShortMarkdownEdit value="old" version={1} label="Goal" canEdit maxChars={500} save={save} reread={async () => ({ value: 'theirs', version: 2 })} errorText={() => ''} kept={{ base, part: 'goal' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.input(await box(), { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard mine and show the latest' }))
    await waitFor(() => expect(keptDrafts().fields).toBe(0))
  })

  it.each([['the sent text goes', null, 0], ['what was typed since stays', 'typed since', 1]])('saved after its box is gone: %s', async (_, since, left) => {
    let answer: () => void = () => undefined
    const save = vi.fn(() => new Promise<void>((done) => { answer = done }))
    renderWithProviders(<ShortMarkdownEdit value="old" version={1} label="Goal" canEdit maxChars={500} save={save} errorText={() => ''} kept={{ base, part: 'goal' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.input(await box(), { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    cleanup()
    if (since) keepEdit(base, { text: since, initial: 'mine', version: 2 })
    await act(async () => answer())
    expect(keptDrafts().fields).toBe(left)
  })

  it('goes when what was saved is the merge of it with someone else\'s save', async () => {
    const goal = (first: string, last: string) => `${first}\n\nmiddle\n\n${last}`
    const save = vi.fn().mockResolvedValueOnce('conflict').mockResolvedValue(undefined)
    renderWithProviders(<ShortMarkdownEdit value={goal('first', 'last')} version={1} label="Goal" canEdit maxChars={500} save={save} reread={async () => ({ value: goal('theirs', 'last'), version: 2 })} errorText={() => ''} kept={{ base, part: 'goal' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.input(await box(), { target: { value: goal('first', 'mine') } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply my changes to the latest' }))
    await waitFor(async () => expect((await box()).value).toBe(goal('theirs', 'mine')))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(goal('theirs', 'mine'), 2, expect.anything()))
    await waitFor(() => expect(keptDrafts().fields).toBe(0))
  })
})
