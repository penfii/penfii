import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TARGET_MARK_MS, useTargetMark } from './useTargetMark'

function Row({ targeted }: { targeted: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const mark = useTargetMark(ref, targeted)
  return <div ref={ref} data-testid="row" className={mark.marked ? 'marked' : ''} onAnimationEnd={mark.onAnimationEnd} />
}

let visibility: 'visible' | 'hidden' = 'visible'
let focused = true
beforeEach(() => {
  visibility = 'visible'
  focused = true
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})
/** A browser sends `animationend`; React under jsdom (no AnimationEvent) listens to the prefixed name, so both are sent. */
function endAnimation() {
  fireEvent(row(), new Event('animationend', { bubbles: true }))
  fireEvent(row(), new Event('webkitAnimationEnd', { bubbles: true }))
}
const row = () => document.querySelector('[data-testid="row"]')!

describe('the mark of a message a link opened', () => {
  it('starts only when the page is visible and focused, and ends with its animation', () => {
    visibility = 'hidden'
    render(<Row targeted />)
    expect(row().className).toBe('')
    visibility = 'visible'
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(row().className).toBe('marked')
    endAnimation()
    expect(row().className).toBe('')
  })

  it('waits for the window focus', () => {
    focused = false
    render(<Row targeted />)
    expect(row().className).toBe('')
    focused = true
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(row().className).toBe('marked')
  })

  it('with reduced motion a timer takes the colour away after 1.5 s', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    render(<Row targeted />)
    expect(row().className).toBe('marked')
    act(() => { vi.advanceTimersByTime(TARGET_MARK_MS) })
    expect(row().className).toBe('')
    vi.unstubAllGlobals()
  })

  it('is never marked when not targeted', () => {
    render(<Row targeted={false} />)
    expect(row().className).toBe('')
  })
})
