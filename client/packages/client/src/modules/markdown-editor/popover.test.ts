import { describe, expect, it } from 'vitest'
import { placeMenu } from './popover'

const vp = { left: 0, top: 0, width: 400, height: 600 }
const caret = (left: number, top: number) => ({ left, top, width: 0, height: 20 })

describe('placeMenu', () => {
  it('goes below the caret line when it fits', () => {
    expect(placeMenu(caret(50, 100), { width: 200, height: 150 }, vp)).toMatchObject({ side: 'below', left: 50, top: 124 })
  })
  it('flips above when there is no room below and more above', () => {
    const spot = placeMenu(caret(50, 500), { width: 200, height: 150 }, vp)
    expect(spot.side).toBe('above')
    expect(spot.top).toBe(500 - 4 - 150)
  })
  it('shrinks to the room on the bigger side when neither fits', () => {
    const spot = placeMenu(caret(10, 200), { width: 200, height: 400 }, { ...vp, height: 300 })
    expect(spot.side).toBe('above')
    expect(spot.maxHeight).toBeLessThan(200)
    expect(spot.top).toBeGreaterThanOrEqual(0)
  })
  it('keeps the menu inside the viewport sideways', () => {
    expect(placeMenu(caret(380, 100), { width: 200, height: 100 }, vp).left).toBe(400 - 200 - 8)
    expect(placeMenu(caret(-30, 100), { width: 200, height: 100 }, vp).left).toBe(8)
  })
  it('counts an open soft keyboard as the bottom edge (visual viewport)', () => {
    const keyboard = { left: 0, top: 0, width: 360, height: 300 }
    expect(placeMenu(caret(20, 250), { width: 200, height: 120 }, keyboard).side).toBe('above')
    // The visual viewport scrolled down: coordinates are in the same space.
    expect(placeMenu(caret(20, 450), { width: 200, height: 120 }, { left: 0, top: 400, width: 360, height: 300 }).side).toBe('below')
  })
})
