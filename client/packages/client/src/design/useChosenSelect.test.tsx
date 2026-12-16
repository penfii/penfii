import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '../i18n/I18nProvider'
import { ChosenSelect } from './ChosenSelect'
import { useChosenSelect } from './useChosenSelect'

function Priority({ value, save }: { value: string; save: (value: string) => void }) {
  const { props } = useChosenSelect(value, save)
  return (
    <select aria-label="Priority" {...props}>
      <option value="LOW">Low</option>
      <option value="MEDIUM">Medium</option>
      <option value="HIGH">High</option>
    </select>
  )
}

const box = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Priority' })
/** What Firefox does on a closed select: the key, then a change to the next value. */
const browse = (key: string, value: string) => {
  fireEvent.keyDown(box(), { key })
  fireEvent.change(box(), { target: { value } })
}

afterEach(cleanup)

// X2-08: a closed native select changes its value on every arrow key (Firefox, Chrome on Windows); saving on change saved
// each value the person browsed past.
describe('a select that saves what the person chose', () => {
  it('saves nothing while the person browses with the arrow keys or by typing, and saves once on Enter', () => {
    const save = vi.fn()
    render(<Priority value="LOW" save={save} />)
    browse('ArrowDown', 'MEDIUM')
    browse('ArrowDown', 'HIGH')
    browse('m', 'MEDIUM')
    expect(save).not.toHaveBeenCalled()
    expect(box().value).toBe('MEDIUM')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('MEDIUM')
  })

  it('saves the shown value once when the person leaves it, and nothing when it is the saved one', () => {
    const save = vi.fn()
    render(<Priority value="LOW" save={save} />)
    browse('ArrowDown', 'MEDIUM')
    browse('ArrowUp', 'LOW')
    fireEvent.blur(box())
    expect(save).not.toHaveBeenCalled()
    browse('ArrowDown', 'HIGH')
    fireEvent.blur(box())
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('HIGH')
  })

  it('puts the saved value back on Escape, and keeps Escape from the panel around it', () => {
    const save = vi.fn()
    const around = vi.fn()
    render(<div onKeyDown={around}><Priority value="LOW" save={save} /></div>)
    browse('ArrowDown', 'MEDIUM')
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(box().value).toBe('LOW')
    const escape = around.mock.calls.map(([event]) => event as { key: string; defaultPrevented: boolean }).find((event) => event.key === 'Escape')
    expect(escape?.defaultPrevented).toBe(true)
    fireEvent.blur(box())
    expect(save).not.toHaveBeenCalled()
  })

  it('saves at once a value picked from the open list, with the mouse or after opening it with the keyboard', () => {
    const save = vi.fn()
    render(<Priority value="LOW" save={save} />)
    fireEvent.pointerDown(box())
    fireEvent.change(box(), { target: { value: 'HIGH' } })
    expect(save).toHaveBeenLastCalledWith('HIGH')
    fireEvent.keyDown(box(), { key: 'ArrowDown', altKey: true })
    fireEvent.change(box(), { target: { value: 'MEDIUM' } })
    expect(save).toHaveBeenLastCalledWith('MEDIUM')
    expect(save).toHaveBeenCalledTimes(2)
  })

  // The lead's case on c4b2f5f: Firefox sends the open list's keys to the select (seen with real keys in Playwright:
  // keydown ArrowDown, ArrowDown, Enter, and only then the change). A pick made with Enter is saved at once, not on leaving.
  it('saves at once a value picked with Enter from a list opened with the keyboard, whose keys reached the select', () => {
    const save = vi.fn()
    render(<Priority value="LOW" save={save} />)
    fireEvent.keyDown(box(), { key: ' ' })
    fireEvent.keyDown(box(), { key: 'ArrowDown' })
    fireEvent.keyDown(box(), { key: 'ArrowDown' })
    fireEvent.keyDown(box(), { key: 'Enter' })
    fireEvent.change(box(), { target: { value: 'HIGH' } })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('HIGH')
    fireEvent.blur(box())
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('says next to the select that a browsed value is not saved yet, until it is saved or put back', () => {
    localStorage.setItem('penfii.locale', 'en-US')
    const save = vi.fn()
    render(
      <I18nProvider>
        <ChosenSelect aria-label="Priority" value="LOW" onChoose={save}>
          <option value="LOW">Low</option>
          <option value="MEDIUM">Medium</option>
        </ChosenSelect>
      </I18nProvider>,
    )
    // The note is a live region that is always there, so a screen reader hears its text when it appears.
    const note = screen.getByRole('status')
    expect(note.textContent).toBe('')
    browse('ArrowDown', 'MEDIUM')
    expect(note.textContent).toBe('Press Enter to save')
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(note.textContent).toBe('')
    browse('ArrowDown', 'MEDIUM')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(note.textContent).toBe('')
    expect(save).toHaveBeenCalledWith('MEDIUM')
  })

  it('keeps the focus on the select while its save runs, and takes no change until it is done', () => {
    localStorage.setItem('penfii.locale', 'en-US')
    const save = vi.fn()
    const view = (busy: boolean) => (
      <I18nProvider>
        <ChosenSelect aria-label="Priority" value="LOW" disabled={busy} onChoose={save}>
          <option value="LOW">Low</option>
          <option value="MEDIUM">Medium</option>
        </ChosenSelect>
      </I18nProvider>
    )
    const { rerender } = render(view(false))
    box().focus()
    fireEvent.change(box(), { target: { value: 'MEDIUM' } })
    expect(save).toHaveBeenCalledTimes(1)
    rerender(view(true))
    expect(document.activeElement).toBe(box())
    expect(box().disabled).toBe(false)
    expect(box().getAttribute('aria-disabled')).toBe('true')
    fireEvent.change(box(), { target: { value: 'MEDIUM' } })
    expect(save).toHaveBeenCalledTimes(1)
    rerender(view(false))
    expect(box().hasAttribute('aria-disabled')).toBe(false)
  })

  // Firefox sends the Escape that closes an open list to the select too: it must close the list, not the panel around it.
  it('keeps the Escape that closes an open list from the panel around it, and lets the next one through', () => {
    const around = vi.fn()
    render(<div onKeyDown={around}><Priority value="LOW" save={vi.fn()} /></div>)
    fireEvent.keyDown(box(), { key: ' ' })
    fireEvent.keyDown(box(), { key: 'ArrowDown' })
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(around.mock.calls.map(([event]) => (event as { key: string }).key)).not.toContain('Escape')
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(around.mock.calls.map(([event]) => (event as { key: string }).key)).toContain('Escape')
  })

  // SEL-1 (WebKit): after the page put the saved value back (Escape), the next arrow key moves the select to the value it
  // last reported, and WebKit sends no change for that. The key's result is read when the key is released.
  it('takes the value a key left in the select when the engine sent no change for it (WebKit after Escape)', () => {
    const save = vi.fn()
    render(<Priority value="LOW" save={save} />)
    browse('ArrowDown', 'MEDIUM')
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(box().value).toBe('LOW')
    fireEvent.keyDown(box(), { key: 'ArrowDown' })
    box().value = 'MEDIUM'
    fireEvent.keyUp(box(), { key: 'ArrowDown' })
    expect(box().value).toBe('MEDIUM')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('MEDIUM')
  })

  it('does not count a key that left the saved value, or one after which the change was sent, as a second browse', () => {
    const save = vi.fn()
    render(<Priority value="LOW" save={save} />)
    fireEvent.keyDown(box(), { key: 'ArrowDown' })
    fireEvent.keyUp(box(), { key: 'ArrowDown' })
    fireEvent.keyDown(box(), { key: 'ArrowDown' })
    fireEvent.change(box(), { target: { value: 'MEDIUM' } })
    fireEvent.keyUp(box(), { key: 'ArrowDown' })
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('MEDIUM')
  })

  // SEL-2: the chosen value stays shown while the save runs; only a refusal puts the saved one back.
  describe('while the save runs', () => {
    const view = (value: string, saving: boolean, save = vi.fn()) => (
      <I18nProvider>
        <ChosenSelect aria-label="Priority" value={value} disabled={saving} holdChosen onChoose={save}>
          <option value="LOW">Low</option>
          <option value="MEDIUM">Medium</option>
          <option value="HIGH">High</option>
        </ChosenSelect>
      </I18nProvider>
    )
    it('does not stay on a refused value when the save ended before its busy state was ever rendered', async () => {
      const save = vi.fn()
      const { rerender } = render(view('LOW', false, save))
      fireEvent.change(box(), { target: { value: 'HIGH' } })
      expect(save).toHaveBeenCalledWith('HIGH')
      // The caller was never rendered busy (the save was refused too fast to show); one timer tick later the saved value is back.
      rerender(view('LOW', false, save))
      expect(box().value).toBe('HIGH')
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
      expect(box().value).toBe('LOW')
    })

    it('shows the chosen value, keeps it when the save went through, and shows the saved one again when it was refused', () => {
      const save = vi.fn()
      const { rerender } = render(view('LOW', false, save))
      fireEvent.change(box(), { target: { value: 'HIGH' } })
      expect(save).toHaveBeenCalledWith('HIGH')
      // The caller's save is running: it disables the select, the value it holds is still the old one.
      rerender(view('LOW', true, save))
      expect(box().value).toBe('HIGH')
      // Refused: nothing changed, the saved value is shown again.
      rerender(view('LOW', false, save))
      expect(box().value).toBe('LOW')

      fireEvent.change(box(), { target: { value: 'MEDIUM' } })
      rerender(view('LOW', true, save))
      expect(box().value).toBe('MEDIUM')
      // Done: the saved value is the chosen one.
      rerender(view('MEDIUM', false, save))
      expect(box().value).toBe('MEDIUM')
    })
  })
})
