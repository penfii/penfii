import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useDemotedHeadings } from './useDemotedHeadings'

function Shell({ children }: { children: ReactNode }) {
  const main = useRef<HTMLElement>(null)
  useDemotedHeadings(main)
  return <main ref={main}>{children}</main>
}

describe('useDemotedHeadings', () => {
  it('has demoted a page heading before the first paint: no frame shows a second level-1 heading', () => {
    const seen: (string | null)[] = []
    // A parent's layout effect runs after its children's and before any passive effect (which runs after paint).
    function Probe() {
      useLayoutEffect(() => {
        seen.push(document.querySelector('main h1')?.getAttribute('aria-level') ?? null)
      }, [])
      return <Shell><h1>Page</h1></Shell>
    }
    render(<Probe />)
    expect(seen).toEqual(['2'])
  })

  it('demotes a heading that appears later and leaves one that already has a level', () => {
    const { container, rerender } = render(<Shell><h1 aria-level={3}>Own</h1></Shell>)
    rerender(<Shell><h1 aria-level={3}>Own</h1><h1 id="late">Late</h1></Shell>)
    return Promise.resolve().then(() => {
      expect(container.querySelector('h1')?.getAttribute('aria-level')).toBe('3')
      expect(container.querySelector('#late')?.getAttribute('aria-level')).toBe('2')
    })
  })

  it('follows the wrapper when the shell swaps it between main and div, and demotes what the new one holds before paint', () => {
    function Swapping({ asMain, children }: { asMain: boolean; children: ReactNode }) {
      const wrapper = useRef<HTMLElement>(null)
      useDemotedHeadings(wrapper)
      const Wrapper = asMain ? 'main' : 'div'
      return <Wrapper ref={wrapper as never}>{children}</Wrapper>
    }
    const seen: (string | null)[] = []
    function Probe({ asMain }: { asMain: boolean }) {
      useLayoutEffect(() => {
        seen.push(document.querySelector('h1')?.getAttribute('aria-level') ?? null)
      })
      return <Swapping asMain={asMain}><h1>Page</h1></Swapping>
    }
    const { rerender, container } = render(<Probe asMain />)
    rerender(<Probe asMain={false} />)
    // The h1 of the replaced wrapper is new: it is demoted in the same commit, and one that appears later is caught too.
    expect(seen).toEqual(['2', '2'])
    const wrapper = container.querySelector('div') as HTMLElement
    const late = document.createElement('h1')
    wrapper.append(late)
    return Promise.resolve().then(() => expect(late.getAttribute('aria-level')).toBe('2'))
  })
})
