import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useChipInView } from './useChipInView'

const IDS = ['one', 'two', 'three', 'four']

function Row({ active }: { active: string | null }) {
  const row = useChipInView(active)
  return <nav {...row}>{IDS.map((id) => <button key={id} type="button" aria-current={active === id ? 'true' : undefined}>{id}</button>)}</nav>
}

/** jsdom lays nothing out: a row 250 wide whose chips are 100 wide and move with what it has scrolled. */
function layOut() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.tagName === 'NAV') return { left: 10, right: 260 } as DOMRect
    const left = 10 + IDS.indexOf(this.textContent ?? '') * 100 - (this.parentElement?.scrollLeft ?? 0)
    return { left, right: left + 100 } as DOMRect
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the chip of the section in view', () => {
  it('is brought into a row that scrolls sideways, and a chip already there moves nothing', () => {
    layOut()
    const { container, rerender } = render(<Row active={null} />)
    const row = container.querySelector('nav')!
    const show = (active: string) => {
      rerender(<Row active={active} />)
      return row.scrollLeft
    }
    expect(show('two')).toBe(0)
    // Past the right edge: just far enough.
    expect(show('four')).toBe(150)
    expect(show('three')).toBe(150)
    // Past the left edge.
    expect(show('one')).toBe(0)
  })

  it('is brought in when the keyboard reaches it, not when it is pressed', () => {
    layOut()
    const { container, getByText } = render(<Row active={null} />)
    const row = container.querySelector('nav')!
    const matches = Element.prototype.matches
    let keyboard = false
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
      return selector === ':focus-visible' ? keyboard : matches.call(this, selector)
    })
    fireEvent.focus(getByText('three'))
    expect(row.scrollLeft).toBe(0)
    keyboard = true
    fireEvent.focus(getByText('four'))
    expect(row.scrollLeft).toBe(150)
  })

  it('leaves the row where the person scrolled it while the section stays the same', () => {
    layOut()
    const { container, rerender } = render(<Row active="one" />)
    const row = container.querySelector('nav')!
    row.scrollLeft = 120
    rerender(<Row active="one" />)
    expect(row.scrollLeft).toBe(120)
  })
})
