import { describe, expect, it } from 'vitest'
import { tipPlace, tipWidth } from './dragTip'

const base = { start: 400, end: 500, shift: 0, resize: false, chartWidth: 1000, text: '2026-12-09 09:00', scale: 1 }

describe('Gantt drag hint place (PFI-146)', () => {
  it('stays on the right of the bar while it fits', () => {
    expect(tipPlace(base)).toEqual({ x: 512, anchor: 'start' })
    // A resize moves the end, and the hint with it.
    expect(tipPlace({ ...base, resize: true, shift: 60 })).toEqual({ x: 572, anchor: 'start' })
  })

  it('goes to the left of the bar, ending at it, when the chart would end before the hint', () => {
    const width = tipWidth(base.text, 1)
    // Exactly fitting is still on the right; one pixel short flips it.
    expect(tipPlace({ ...base, chartWidth: 512 + width }).anchor).toBe('start')
    expect(tipPlace({ ...base, chartWidth: 512 + width - 1 })).toEqual({ x: 388, anchor: 'end' })
    // A bar dragged to the end carries its hint: the drag's shift counts for the decision.
    expect(tipPlace({ ...base, shift: 450 })).toEqual({ x: 388, anchor: 'end' })
  })

  it('grows with the text size: the gap and the width are scaled', () => {
    expect(tipPlace({ ...base, scale: 2, chartWidth: 5000 })).toEqual({ x: 524, anchor: 'start' })
    expect(tipWidth('abcd', 2)).toBe(2 * tipWidth('abcd', 1))
    expect(tipPlace({ ...base, scale: 2, chartWidth: 700 })).toEqual({ x: 376, anchor: 'end' })
  })
})
