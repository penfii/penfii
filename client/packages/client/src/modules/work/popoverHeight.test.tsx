// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Popover } from './Popover'

describe('a Popover panel taller than the room under it', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('is limited again when its content grows after it opened', () => {
    let notify: () => void = () => undefined
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { notify = callback }
      observe() {}
      disconnect() {}
    })
    let height = 100
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      const limit = Number.parseFloat(this.style.maxHeight)
      return this.classList.contains('pop-panel') && !Number.isNaN(limit) ? Math.min(height, limit) : height
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 200, bottom: 300, left: 0, right: 100, width: 100, height: 100, x: 0, y: 200, toJSON: () => ({}) })
    vi.stubGlobal('innerHeight', 500)
    render(<Popover label="Filter">{() => <p>content</p>}</Popover>)
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
    const panel = screen.getByRole('dialog')
    expect(panel.style.maxHeight).toBe('')
    height = 900
    act(() => notify())
    expect(panel.style.maxHeight).toBe('292px')
  })
})
