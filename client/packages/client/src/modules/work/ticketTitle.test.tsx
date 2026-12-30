import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { TicketTitle, singleLineTitle, titleVisibleLines } from './TicketTitle'

const SAVED = 'Original title'

function Host({ onSave, canEdit = true, failed = false, title = SAVED }: { onSave: (value: string) => Promise<boolean>; canEdit?: boolean; failed?: boolean; title?: string }) {
  const [draft, setDraft] = useState(title)
  return (
    <div>
      <TicketTitle title={title} canEdit={canEdit} draft={draft} onDraft={setDraft} onSave={onSave} failed={failed} onDismissFailure={() => undefined} />
      <button type="button">outside</button>
    </div>
  )
}

function mount(props: Partial<Parameters<typeof Host>[0]> & { onSave: (value: string) => Promise<boolean> }) {
  render(<I18nProvider><Host {...props} /></I18nProvider>)
  return screen.getByRole('textbox', { name: 'Title' }) as HTMLTextAreaElement
}

/** A pointer press as a browser sends it: pointerdown, mousedown (focus moves unless prevented), then click. */
function press(button: HTMLElement) {
  const down = fireEvent.pointerDown(button)
  const mouse = fireEvent.mouseDown(button)
  if (down && mouse) act(() => button.focus())
  fireEvent.click(button)
}

function edit(field: HTMLTextAreaElement, value: string) {
  act(() => field.focus())
  fireEvent.change(field, { target: { value } })
}

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

describe('ticket title saves', () => {
  it('sends nothing when the edit is cancelled with the Cancel button, and restores the title', async () => {
    const onSave = vi.fn(async () => true)
    const field = mount({ onSave })
    edit(field, 'Changed')
    press(screen.getByRole('button', { name: 'Cancel title edit' }))
    await act(async () => undefined)
    expect(onSave).not.toHaveBeenCalled()
    expect(field.value).toBe(SAVED)
  })

  it('sends nothing on Escape, also when focus leaves afterwards', async () => {
    const onSave = vi.fn(async () => true)
    const field = mount({ onSave })
    edit(field, 'Changed')
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(field.value).toBe(SAVED)
    act(() => screen.getByRole('button', { name: 'outside' }).focus())
    await act(async () => undefined)
    expect(onSave).not.toHaveBeenCalled()
  })

  it('does not treat a keyboard move to its own buttons as leaving, and Cancel from the keyboard sends nothing', async () => {
    const onSave = vi.fn(async () => true)
    const field = mount({ onSave })
    edit(field, 'Changed')
    const cancel = screen.getByRole('button', { name: 'Cancel title edit' })
    act(() => cancel.focus())
    expect(onSave).not.toHaveBeenCalled()
    fireEvent.click(cancel)
    await act(async () => undefined)
    expect(onSave).not.toHaveBeenCalled()
    expect(field.value).toBe(SAVED)
    expect(document.activeElement).toBe(field)
  })

  it('sends one save for Save followed by the blur it causes', async () => {
    const onSave = vi.fn(async () => true)
    const field = mount({ onSave })
    edit(field, 'Changed once')
    press(screen.getByRole('button', { name: 'Save title' }))
    act(() => field.blur())
    await act(async () => undefined)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith('Changed once')
  })

  it('sends one save for Enter followed by the blur, and none for Enter while an IME composes', async () => {
    let finish: (ok: boolean) => void = () => undefined
    const onSave = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
    const field = mount({ onSave })
    edit(field, '한글 제목')
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true, keyCode: 229 })
    expect(onSave).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(field)
    fireEvent.keyDown(field, { key: 'Enter' })
    act(() => field.blur())
    expect(onSave).toHaveBeenCalledTimes(1)
    // While it runs the field cannot change and says it is saving.
    expect(field.readOnly).toBe(true)
    await act(async () => finish(true))
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('saves once when focus really leaves the title', async () => {
    const onSave = vi.fn(async () => true)
    const field = mount({ onSave })
    edit(field, 'Elsewhere')
    act(() => screen.getByRole('button', { name: 'outside' }).focus())
    await act(async () => undefined)
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('keeps the typed title after a failed save and offers retry and cancel; cancel sends nothing more', async () => {
    const onSave = vi.fn(async () => false)
    const field = mount({ onSave, failed: true })
    edit(field, 'Will fail')
    fireEvent.keyDown(field, { key: 'Enter' })
    await act(async () => undefined)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(field.value).toBe('Will fail')
    expect(screen.getByRole('alert').textContent).toContain('The title was not saved')
    press(screen.getAllByRole('button', { name: 'Cancel title edit' })[0])
    await act(async () => undefined)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(field.value).toBe(SAVED)
  })

  it('does not send a title again that failed, when the field is visited and left; a changed one is sent', async () => {
    const onSave = vi.fn(async () => false)
    const field = mount({ onSave, failed: true })
    const outside = screen.getByRole('button', { name: 'outside' })
    edit(field, 'Will fail')
    fireEvent.keyDown(field, { key: 'Enter' })
    await act(async () => undefined)
    act(() => field.focus())
    act(() => outside.focus())
    await act(async () => undefined)
    expect(onSave).toHaveBeenCalledTimes(1)
    edit(field, 'Will fail again')
    act(() => outside.focus())
    await act(async () => undefined)
    expect(onSave).toHaveBeenCalledTimes(2)
  })

  it('counts the title as the server does, never cuts it, and sends nothing while it is over (PFI-139)', async () => {
    const onSave = vi.fn(async () => true)
    const field = mount({ onSave })
    expect(field.getAttribute('maxlength')).toBeNull()
    // 300 emoji are 600 UTF-16 units and 300 scalars: kept whole and sent.
    edit(field, '👍'.repeat(300))
    expect(field.value).toBe('👍'.repeat(300))
    expect(field.getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByText('300 of 300 characters · 0 left')).toBeTruthy()
    // One over: kept as typed, marked in words, and neither Enter, Save nor leaving sends it.
    edit(field, `${'👍'.repeat(300)}!`)
    expect(field.value).toBe(`${'👍'.repeat(300)}!`)
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText(/301 of 300 characters · 1 over the limit/)).toBeTruthy()
    fireEvent.keyDown(field, { key: 'Enter' })
    press(screen.getByRole('button', { name: 'Save title' }))
    act(() => screen.getByRole('button', { name: 'outside' }).focus())
    await act(async () => undefined)
    expect(onSave).not.toHaveBeenCalled()
    // The line stays after focus has left, so the unsaved long title is not silent.
    expect(screen.getByText(/301 of 300 characters/)).toBeTruthy()
    edit(field, ` ${'👍'.repeat(300)} `)
    act(() => screen.getByRole('button', { name: 'outside' }).focus())
    await act(async () => undefined)
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('turns pasted line breaks into spaces', () => {
    const field = mount({ onSave: vi.fn(async () => true) })
    edit(field, 'one\ntwo\r\nthree')
    expect(field.value).toBe('one two three')
    expect(singleLineTitle('a b')).toBe('a b')
  })

  it('shows six lines at most, fewer on a short visible height, never under two', () => {
    expect(titleVisibleLines(900)).toBe(6)
    expect(titleVisibleLines(400)).toBe(4)
    expect(titleVisibleLines(150)).toBe(2)
  })

  it('counts lines by the line height in use, so a larger text size gives fewer lines in the same height', () => {
    expect(titleVisibleLines(900, 28)).toBe(6)
    expect(titleVisibleLines(900, 56)).toBe(4)
  })

  it('shows a read-only title as text, not a field', () => {
    render(<I18nProvider><Host onSave={vi.fn(async () => true)} canEdit={false} /></I18nProvider>)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('heading', { name: SAVED })).toBeTruthy()
  })
})

describe('a title longer than the six lines of the field', () => {
  it('says that there is more, shows all of it on request and folds again', () => {
    // The layout is not computed here: the field's content is 12 lines of 28 px.
    const height = vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockReturnValue(12 * 28)
    render(<I18nProvider><Host onSave={vi.fn(async () => true)} /></I18nProvider>)
    const field = screen.getByRole<HTMLTextAreaElement>('textbox')
    const more = screen.getByRole('button', { expanded: false })
    expect(field.style.height).toBe('168px')
    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(field.style.height).toBe('336px')
    fireEvent.click(more)
    expect(field.style.height).toBe('168px')
    height.mockRestore()
  })
})
