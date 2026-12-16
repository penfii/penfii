import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ResizablePanel } from './ResizablePanel'
import { PANE_KEY_PREFIX, useResizableWidth } from './useResizableWidth'

// PFI-089 #1 (responsive contract §4): one resize mechanism for side panels, stored under `penfii.pane.<name>`.
function setViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  act(() => {
    window.dispatchEvent(new Event('resize'))
  })
}
const press = (clientX: number, timeStamp: number) =>
  ({ clientX, timeStamp, pointerId: 1, preventDefault() {} }) as unknown as ReactPointerEvent<HTMLElement>
function pointer(type: string, clientX: number) {
  const event = new Event(type) as Event & { clientX: number; pointerId: number }
  Object.assign(event, { clientX, pointerId: 1 })
  act(() => {
    window.dispatchEvent(event)
  })
}
const KEY = `${PANE_KEY_PREFIX}test`
const panel = (extra: { onClose?: () => void; room?: () => number } = {}) =>
  renderHook(() => useResizableWidth({ name: 'test', min: 200, max: 600, fallback: 300, ...extra }))

beforeEach(() => {
  localStorage.clear()
  setViewport(1600)
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('a resizable side panel', () => {
  it('opens at the fallback, and at the stored wish under penfii.pane.<name>', () => {
    expect(panel().result.current.width).toBe(300)
    cleanup()
    localStorage.setItem(KEY, '420')
    expect(panel().result.current.width).toBe(420)
  })

  it('takes a missing, invalid or too small stored value for the fallback', () => {
    for (const stored of ['abc', '-5', '150', 'NaN']) {
      localStorage.setItem(KEY, stored)
      expect(panel().result.current.width).toBe(300)
      cleanup()
    }
  })

  it('shows the wish clamped to the room and gives it back when the window grows, without storing the clamped width', () => {
    localStorage.setItem(KEY, '560')
    const { result } = panel()
    expect(result.current.width).toBe(560)
    setViewport(900) // half the window: 450
    expect(result.current.width).toBe(450)
    expect(result.current.max).toBe(450)
    setViewport(1600)
    expect(result.current.width).toBe(560)
    expect(localStorage.getItem(KEY)).toBe('560')
  })

  it('stores the dragged width when the drag ends, and nothing for a press without a move', () => {
    const { result } = panel()
    act(() => result.current.beginDrag(press(1000, 1_000), -1))
    pointer('pointerup', 1000)
    expect(localStorage.getItem(KEY)).toBeNull()
    act(() => result.current.beginDrag(press(1000, 5_000), -1))
    pointer('pointermove', 950)
    expect(result.current.width).toBe(350)
    expect(localStorage.getItem(KEY)).toBeNull()
    pointer('pointerup', 900)
    expect(result.current.width).toBe(400)
    expect(localStorage.getItem(KEY)).toBe('400')
  })

  it('keeps and stores the width shown when the browser ends a drag, and ignores the pointer after it', () => {
    const { result } = panel()
    act(() => result.current.beginDrag(press(1000, 1_000), -1))
    pointer('pointermove', 950)
    pointer('pointercancel', 950)
    expect(result.current.width).toBe(350)
    expect(localStorage.getItem(KEY)).toBe('350')
    act(() => result.current.beginDrag(press(1000, 5_000), -1))
    pointer('pointermove', 900)
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(localStorage.getItem(KEY)).toBe('450')
    pointer('pointermove', 700)
    expect(result.current.width).toBe(450)
  })

  it('stops at the narrowest width when it has no close, and closes past it without storing when it has one', () => {
    const plain = panel()
    act(() => plain.result.current.beginDrag(press(1000, 1_000), -1))
    pointer('pointerup', 1200)
    expect(plain.result.current.width).toBe(200)
    cleanup()
    localStorage.setItem(KEY, '380')
    const onClose = vi.fn()
    const closing = panel({ onClose })
    act(() => closing.result.current.beginDrag(press(1000, 9_000), -1))
    pointer('pointermove', 1300)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(closing.result.current.width).toBe(380)
    expect(localStorage.getItem(KEY)).toBe('380')
  })

  it('goes back to the fallback and forgets the wish on a second press within half a second', () => {
    localStorage.setItem(KEY, '500')
    const { result } = panel()
    act(() => result.current.beginDrag(press(1000, 1_000), -1))
    pointer('pointerup', 1000)
    act(() => result.current.beginDrag(press(1000, 1_300), -1))
    expect(result.current.width).toBe(300)
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('moves by the keyboard inside its limits and stores it', () => {
    const { result } = panel()
    act(() => result.current.nudge(64))
    expect(result.current.width).toBe(364)
    act(() => result.current.nudge(-1000))
    expect(result.current.width).toBe(200)
    expect(localStorage.getItem(KEY)).toBe('200')
  })

  it('keeps the width in memory when the storage refuses it', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const { result } = panel()
    act(() => result.current.nudge(100))
    expect(result.current.width).toBe(400)
  })

  it('renders a focusable separator with its limits and gives the width to the layout as --pane-width', () => {
    localStorage.setItem(KEY, '320')
    render(<ResizablePanel name="test" min={200} max={600} fallback={300} label="Panel width" ariaLabel="Info"><p>body</p></ResizablePanel>)
    const handle = screen.getByRole('separator', { name: 'Panel width' })
    expect(handle.getAttribute('aria-valuenow')).toBe('320')
    expect(handle.getAttribute('aria-valuemin')).toBe('200')
    expect(screen.getByRole('complementary', { name: 'Info' }).style.getPropertyValue('--pane-width')).toBe('320px')
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true })
    expect(handle.getAttribute('aria-valuenow')).toBe('384')
    expect(localStorage.getItem(KEY)).toBe('384')
  })
})
