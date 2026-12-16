import { describe, expect, it } from 'vitest'
import { caretScrollDelta, keyboardIsUp } from './scroll'

describe('keeping the caret above the on-screen keyboard', () => {
  const visible = { top: 60, bottom: 500 }
  it('does not scroll while the caret line is inside the visible band', () => {
    expect(caretScrollDelta({ top: 200, bottom: 220 }, visible)).toBe(0)
  })
  it('scrolls down by what the keyboard covers, plus the margin', () => {
    expect(caretScrollDelta({ top: 600, bottom: 620 }, visible)).toBe(620 + 24 - 500)
  })
  it('scrolls up when the caret is under the sticky tools', () => {
    expect(caretScrollDelta({ top: 70, bottom: 90 }, visible)).toBe(70 - 24 - 60)
  })
  it('sees a keyboard only when the visible height is far below the window', () => {
    expect(keyboardIsUp({ height: 508 }, 844)).toBe(true)
    expect(keyboardIsUp({ height: 830 }, 844)).toBe(false)
    expect(keyboardIsUp(null, 844)).toBe(false)
  })
})
