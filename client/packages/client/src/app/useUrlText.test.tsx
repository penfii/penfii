import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useUrlText } from './useUrlText'

function Box({ fromUrl, commit }: { fromUrl: string; commit: (text: string) => void }) {
  const text = useUrlText(fromUrl, commit)
  return <input aria-label="filter" {...text} />
}

const box = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'filter' })
const type = (value: string) => fireEvent.change(box(), { target: { value } })

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

// The order of events is set by hand: keys typed before the address has caught up (X2-02), never a real wait.
describe('a text box kept in the address', () => {
  it('keeps every letter typed while the address still holds an older text', () => {
    const commit = vi.fn()
    const view = render(<Box fromUrl="" commit={commit} />)
    type('I'); type('In'); type('Inf')
    // A render with an address written for an earlier key, or none yet, must not take the letters back.
    view.rerender(<Box fromUrl="" commit={commit} />)
    expect(box().value).toBe('Inf')
    type('Info')
    act(() => { vi.runAllTimers() })
    expect(commit).toHaveBeenCalledTimes(1)
    expect(commit).toHaveBeenLastCalledWith('Info')
    type('Infor')
    // The address of the earlier write arrives after the next key.
    view.rerender(<Box fromUrl="Info" commit={commit} />)
    expect(box().value).toBe('Infor')
  })

  it('keeps the space typed before the next word when the address trims the text', () => {
    const commit = vi.fn()
    const view = render(<Box fromUrl="" commit={commit} />)
    type('로그인 ')
    act(() => { vi.runAllTimers() })
    expect(commit).toHaveBeenLastCalledWith('로그인 ')
    view.rerender(<Box fromUrl="로그인" commit={commit} />)
    expect(box().value).toBe('로그인 ')
  })

  it('takes a text the box did not send: Back, a link, Clear filters', () => {
    const commit = vi.fn()
    const view = render(<Box fromUrl="old" commit={commit} />)
    type('olde')
    view.rerender(<Box fromUrl="" commit={commit} />)
    expect(box().value).toBe('')
    // The write that was waiting is dropped: it would undo the Clear.
    act(() => { vi.runAllTimers() })
    expect(commit).not.toHaveBeenCalled()
  })

  it('never writes while a syllable is being composed, and writes the whole syllable after', () => {
    const commit = vi.fn()
    render(<Box fromUrl="" commit={commit} />)
    fireEvent.compositionStart(box())
    type('ㄹ'); type('로')
    act(() => { vi.runAllTimers() })
    expect(commit).not.toHaveBeenCalled()
    expect(box().value).toBe('로')
    fireEvent.compositionEnd(box(), { data: '로' })
    act(() => { vi.runAllTimers() })
    expect(commit).toHaveBeenLastCalledWith('로')
  })

  it('writes at once when the box loses the focus, and not at all when nothing changed', () => {
    const commit = vi.fn()
    render(<Box fromUrl="a" commit={commit} />)
    fireEvent.blur(box())
    expect(commit).not.toHaveBeenCalled()
    type('ab')
    fireEvent.blur(box())
    expect(commit).toHaveBeenCalledWith('ab')
  })
})
