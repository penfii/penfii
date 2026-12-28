import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { ShortMarkdownField, ShortMarkdownView } from './ShortField'
import { SHORT_COUNT_SAY_MS } from '../../ui/ShortCountLine'
import { renderWithProviders } from '../../test/renderWithProviders'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

function Host({ initial = '', max = 10, counter }: { initial?: string; max?: number; counter?: 'always' | 'over' }) {
  const [value, setValue] = useState(initial)
  return <ShortMarkdownField label="Goal" value={value} onChange={setValue} maxChars={max} counter={counter} />
}

async function editor() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
    if (!found) throw new Error('editor not loaded')
    return found
  })
}

const count = () => document.querySelector<HTMLElement>('.short-count')
const news = () => document.querySelector<HTMLElement>('[data-short-count-news]')!.textContent
// The status is emptied and then set, so that the same sentence said again is a change too.
const pause = () => act(() => { vi.advanceTimersByTime(SHORT_COUNT_SAY_MS + 50) })

async function typed(box: HTMLTextAreaElement, value: string) {
  fireEvent.input(box, { target: { value } })
  await act(async () => {})
}

describe('ShortMarkdownField count (PFI-118)', () => {
  it('shows current of max while writing, says near and over in words, and links the count to the text', async () => {
    renderWithProviders(<Host />)
    const box = await editor()
    expect(count()?.textContent).toBe('0 of 10 characters')
    expect(count()?.dataset.state).toBe('normal')
    expect(box.getAttribute('aria-describedby')).toBe(count()?.id)
    await typed(box, '가나다라마바사아자')
    expect(count()?.textContent).toBe('9 of 10 characters · 1 left')
    expect(count()?.dataset.state).toBe('near')
    await typed(box, '가나다라마바사아자차')
    expect(count()?.dataset.state, 'exactly the limit is still valid').toBe('near')
    expect(box.getAttribute('aria-invalid')).toBeNull()
    await typed(box, '가나다라마바사아자차카👍')
    expect(count()?.textContent).toBe('12 of 10 characters · 2 over the limit, so it cannot be saved. Shorten it by 2.')
    expect(box.getAttribute('aria-invalid')).toBe('true')
    expect(screen.queryByRole('alert'), 'the count is not an alert').toBeNull()
    await typed(box, '가나')
    expect(count()?.dataset.state, 'the over state clears when the text is back within the limit').toBe('normal')
    expect(box.getAttribute('aria-invalid')).toBeNull()
  })

  it('counts as the server does: emoji and combining marks by scalar, surrounding spaces not at all', async () => {
    renderWithProviders(<Host max={500} />)
    const box = await editor()
    await typed(box, '  👨‍👩‍👧 é **x**\n ')
    expect(count()?.textContent).toBe('14 of 500 characters')
  })

  it('never cuts the text: a paste over the limit stays whole', async () => {
    renderWithProviders(<Host max={5} />)
    const box = await editor()
    const long = '가'.repeat(600)
    await typed(box, long)
    expect(box.value).toBe(long)
    expect(count()?.dataset.state).toBe('over')
  })

  it('says a change of state once when typing pauses, never per keystroke and never the state it opened in', async () => {
    renderWithProviders(<Host initial={'가'.repeat(12)} />)
    const box = await editor()
    vi.useFakeTimers()
    pause()
    expect(news(), 'the state the field opened in is not said').toBe('')
    await typed(box, '가'.repeat(11))
    pause()
    expect(news(), 'over → over says nothing').toBe('')
    await typed(box, '가'.repeat(3))
    await typed(box, '가'.repeat(4))
    pause()
    expect(news()).toBe('Back within the character limit.')
    await typed(box, '가'.repeat(5))
    pause()
    expect(news(), 'normal → normal says nothing new').toBe('Back within the character limit.')
    await typed(box, '가'.repeat(9))
    pause()
    expect(news()).toBe('Near the character limit: 1 left.')
    await typed(box, '가'.repeat(11))
    await typed(box, '가'.repeat(9))
    pause()
    expect(news(), 'a state left again before the pause is not said').toBe('Near the character limit: 1 left.')
    await typed(box, '가'.repeat(13))
    pause()
    expect(news()).toBe('Over the character limit by 3. Shorten the text to save it.')
  })

  it('with counter="over" shows nothing until the text is over, and does not announce near', async () => {
    renderWithProviders(<Host counter="over" />)
    const box = await editor()
    expect(count()).toBeNull()
    expect(box.getAttribute('aria-describedby')).toBeNull()
    vi.useFakeTimers()
    await typed(box, '가'.repeat(10))
    pause()
    expect(count()).toBeNull()
    expect(news()).toBe('')
    await typed(box, '가'.repeat(11))
    pause()
    expect(count()?.dataset.state).toBe('over')
    expect(news()).toBe('Over the character limit by 1. Shorten the text to save it.')
  })

  it('reading views show no count', async () => {
    renderWithProviders(<ShortMarkdownView source="Some goal" />)
    expect(await screen.findByText('Some goal')).toBeTruthy()
    expect(count()).toBeNull()
  })
})
