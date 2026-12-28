import { cleanup, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useShowRefusal } from './useShowRefusal'

function Box({ refused }: { refused: boolean }) {
  const notice = useRef<HTMLDivElement>(null)
  useShowRefusal(refused, notice)
  return (
    <>
      <textarea aria-label="draft" defaultValue="what I wrote" />
      <button type="button">Save</button>
      {refused ? <div ref={notice} role="alert" tabIndex={-1}>saved first</div> : null}
    </>
  )
}

const scrolled = vi.fn()

describe('a refused save shows its reason where the person is (UI-4 P-1)', () => {
  afterEach(() => {
    cleanup()
    scrolled.mockReset()
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  })
  const show = () => {
    HTMLElement.prototype.scrollIntoView = scrolled
    const view = render(<Box refused={false} />)
    return { refuse: () => view.rerender(<Box refused />), box: screen.getByRole<HTMLTextAreaElement>('textbox') }
  }

  it('brings it into view and focuses it, once', () => {
    const { refuse } = show()
    screen.getByRole('button').focus()
    refuse()
    expect(scrolled).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByRole('alert'))
    refuse()
    expect(scrolled).toHaveBeenCalledTimes(1)
  })

  it('leaves the focus and the caret in a box the person is still in', () => {
    const { refuse, box } = show()
    box.focus()
    box.setSelectionRange(4, 4)
    refuse()
    expect(scrolled).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(box)
    expect([box.selectionStart, box.value]).toEqual([4, 'what I wrote'])
  })
})
