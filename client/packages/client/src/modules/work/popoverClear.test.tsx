// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Popover } from './Popover'

const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) })

/** A button low in a column, a composer standing at the foot of the column, a window 600 px high. The list the button is in
 * starts at `listTop`, under the header of the column. */
function open(naturalHeight: number, listTop = 0) {
  vi.stubGlobal('innerHeight', 600)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const limit = Number.parseFloat(this.style.maxHeight)
    return this.classList.contains('pop-panel') && !Number.isNaN(limit) ? Math.min(naturalHeight, limit) : naturalHeight
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('composer')) return rect(525, 600)
    if (this.classList.contains('author-link')) return rect(400, 420)
    if (this.classList.contains('scroller')) return rect(listTop, 525)
    return rect(424, 424 + naturalHeight)
  })
  render(<div className="column"><div className="scroller"><Popover label="Ana" className="author-link" clearOf=".composer">{() => <p>card</p>}</Popover></div><div className="composer" /></div>)
  fireEvent.click(screen.getByRole('button', { name: 'Ana' }))
  return screen.getByRole('dialog')
}

describe('a Popover that must stay clear of the composer at the foot of its column', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('opens above its button when the room above is larger than the room down to the composer', () => {
    const panel = open(300)
    expect(panel.classList.contains('above')).toBe(true)
    expect(panel.style.maxHeight).toBe('')
  })

  it('is limited to the room on the side it opens, so it never goes under the composer or the window top', () => {
    const panel = open(900)
    expect(panel.classList.contains('above')).toBe(true)
    expect(panel.style.maxHeight).toBe('388px')
  })

  it('never goes above the list it is in, which would cut it under the header of the column', () => {
    const panel = open(900, 72)
    expect(panel.classList.contains('above')).toBe(true)
    expect(panel.style.maxHeight).toBe('316px')
  })

  it('opens below its button when the room up to the header is the smaller one', () => {
    const panel = open(900, 310)
    expect(panel.classList.contains('above')).toBe(false)
    expect(panel.style.maxHeight).toBe('96px')
  })
})
