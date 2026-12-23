import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { TicketTitle } from './TicketTitle'

// PFI-242: the line under the title folds only after the press that took focus away has clicked. The event orders are
// those of a browser: a touch moves focus after pointerup (archive/v072-work probe of Chromium, Firefox and WebKit).

function Host() {
  const [draft, setDraft] = useState('Title')
  return (
    <div>
      <TicketTitle title="Title" canEdit draft={draft} onDraft={setDraft} onSave={async () => true} failed={false} onDismissFailure={() => undefined} />
      <button type="button">State</button>
    </div>
  )
}

/** jsdom has no PointerEvent: the type is all the component reads. */
function pointer(target: Element, type: string, pointerType: 'mouse' | 'touch' = 'mouse') {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  fireEvent(target, event)
}
const tick = () => act(() => { vi.advanceTimersByTime(1) })
const shown = () => document.querySelector('.ticket-title-meta') !== null

function editing() {
  render(<I18nProvider><Host /></I18nProvider>)
  const field = screen.getByRole('textbox', { name: 'Title' })
  act(() => field.focus())
  expect(shown()).toBe(true)
  return { field, other: screen.getByRole('button', { name: 'State' }) }
}

beforeEach(() => { localStorage.setItem('penfii.locale', 'en-US'); vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('the line under an edited title (PFI-242)', () => {
  it('stays through a mouse press on something else until its click has run', () => {
    const { other } = editing()
    pointer(other, 'pointerdown')
    fireEvent.mouseDown(other)
    act(() => other.focus())
    tick()
    expect(shown()).toBe(true)
    pointer(other, 'pointerup')
    fireEvent.mouseUp(other)
    expect(shown()).toBe(true)
    fireEvent.click(other)
    expect(shown()).toBe(true)
    tick()
    expect(shown()).toBe(false)
  })

  it('stays through a tap, where focus moves after pointerup', () => {
    const { other } = editing()
    pointer(other, 'pointerdown', 'touch')
    pointer(other, 'pointerup', 'touch')
    tick()
    fireEvent.mouseDown(other)
    act(() => other.focus())
    tick()
    expect(shown()).toBe(true)
    fireEvent.mouseUp(other)
    fireEvent.click(other)
    expect(shown()).toBe(true)
    tick()
    expect(shown()).toBe(false)
  })

  it.each(['pointerup', 'pointercancel'])('folds when a press ends with %s and no click', (end) => {
    const { other } = editing()
    pointer(other, 'pointerdown')
    act(() => other.focus())
    pointer(document.body, end)
    tick()
    expect(shown()).toBe(false)
  })

  it('folds at the next key when nothing else ended the press', () => {
    const { other } = editing()
    pointer(other, 'pointerdown', 'touch')
    act(() => other.focus())
    tick()
    expect(shown()).toBe(true)
    fireEvent.keyDown(other, { key: 'Tab' })
    expect(shown()).toBe(false)
  })

  it('folds at once when the keyboard moves focus', () => {
    const { other } = editing()
    act(() => other.focus())
    expect(shown()).toBe(false)
  })

  it('stays open when focus returns to the title before the press is over', () => {
    const { field, other } = editing()
    pointer(other, 'pointerdown')
    act(() => other.focus())
    act(() => field.focus())
    pointer(field, 'pointerup')
    tick()
    expect(shown()).toBe(true)
  })
})
