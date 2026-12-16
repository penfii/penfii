import { describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { quoted, useRevealTarget } from './revealTarget'

describe('where a link into a Doc lands', () => {
  it('quotes selector values', () => {
    expect(quoted('a"b\\c')).toBe('a\\"b\\\\c')
  })

  it('brings the target into view once it is drawn and marks it', async () => {
    const scrolled = vi.fn()
    function Page({ show }: { show: boolean }) {
      useRevealTarget('[data-comment-id="k1"]')
      return <ol>{show ? <li data-comment-id="k1" ref={(node) => { if (node) node.scrollIntoView = scrolled }}>comment</li> : null}</ol>
    }
    const view = render(<Page show={false} />)
    view.rerender(<Page show />)
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith({ block: 'center' }))
    // The mark is a rule for the target, removed with the page.
    expect(document.head.querySelector('style[data-reveal]')?.textContent).toContain('[data-comment-id="k1"]')
    view.unmount()
    expect(document.head.querySelector('style[data-reveal]')).toBeNull()
  })
})
