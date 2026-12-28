import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ShortMarkdownEdit } from './ShortEdit'
import { renderWithProviders } from '../../test/renderWithProviders'
import { descriptionProblem } from '../../shell/channelName'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => cleanup())

async function editor() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
    if (!found) throw new Error('editor not loaded')
    return found
  })
}

function mount(props: Partial<React.ComponentProps<typeof ShortMarkdownEdit>> = {}) {
  const save = vi.fn().mockResolvedValue(undefined)
  renderWithProviders(<ShortMarkdownEdit value="Old **goal**" label="Goal" canEdit maxChars={500} save={save} errorText={() => 'Could not save.'} {...props} />)
  return save
}

describe('ShortMarkdownEdit (PFI-106)', () => {
  it('reads with the shared renderer and offers Edit only to a person who may', async () => {
    mount({ canEdit: false })
    expect((await screen.findByText('goal')).tagName).toBe('STRONG')
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  })

  it('edits in place and saves the trimmed Markdown source; an empty text is null', async () => {
    const save = mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const box = await editor()
    expect(box.value).toBe('Old **goal**')
    fireEvent.input(box, { target: { value: '  New *goal*\n- a\n- b  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith('New *goal*\n- a\n- b', 0, 'Old **goal**'))
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.input(await editor(), { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(null, 0, 'Old **goal**'))
  })

  it('keeps the text and says why when the save fails; only Cancel edit drops it', async () => {
    const save = mount({ save: vi.fn().mockRejectedValue(new Error('x')) })
    void save
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.input(await editor(), { target: { value: 'Typed text' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save.')
    expect((await editor()).value).toBe('Typed text')
    fireEvent.keyDown(await editor(), { key: 'Escape' })
    expect((await editor()).value, 'Escape does not drop a changed text').toBe('Typed text')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeTruthy()
  })

  it('does not save a text over the limit', async () => {
    const save = mount({ maxChars: 5 })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.input(await editor(), { target: { value: '가나다라마바' } })
    expect(document.querySelector('.short-count')?.textContent).toBe('6 of 5 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(save).not.toHaveBeenCalled()
  })
})

describe('the channel description rule', () => {
  it('allows line breaks and tabs, refuses other control characters and 2001 characters', () => {
    expect(descriptionProblem('one\n\n- two\tthree\r\n')).toBe(false)
    expect(descriptionProblem('a\u0007b')).toBe(true)
    expect(descriptionProblem('가'.repeat(2001))).toBe(true)
    expect(descriptionProblem('가'.repeat(2000))).toBe(false)
  })
})
