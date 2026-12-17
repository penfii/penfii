import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useShown } from './useShown'

// An observer the test drives by hand: it keeps the callback so that the records of several frames can be delivered in one batch.
const observers: Array<{ deliver: (shown: boolean[]) => void }> = []
class HandObserver {
  private readonly callback: IntersectionObserverCallback
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
    observers.push({
      deliver: (shown) => this.callback(
        shown.map((value) => ({ isIntersecting: value, intersectionRatio: value ? 1 : 0 }) as IntersectionObserverEntry),
        this as unknown as IntersectionObserver,
      ),
    })
  }
  observe() {}
  disconnect() {}
  unobserve() {}
  takeRecords() { return [] }
}

function Probe({ root, onVisible }: { root: HTMLElement; onVisible: (seq: number, shown: boolean) => void }) {
  const ref = useShown(root, 7, onVisible)
  return <div ref={ref} />
}

beforeEach(() => {
  observers.length = 0
  vi.stubGlobal('IntersectionObserver', HandObserver)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('useShown with records that arrive late', () => {
  it('follows the last record of a batch: not in view when first observed, in view when the page got to it', () => {
    const onVisible = vi.fn()
    render(<Probe root={document.body} onVisible={onVisible} />)
    onVisible.mockClear()
    observers[0]!.deliver([false, true])
    expect(onVisible).toHaveBeenLastCalledWith(7, true)
  })

  it('reports not in view when the element was in view and left before the batch arrived', () => {
    const onVisible = vi.fn()
    render(<Probe root={document.body} onVisible={onVisible} />)
    onVisible.mockClear()
    observers[0]!.deliver([true, false])
    expect(onVisible).toHaveBeenLastCalledWith(7, false)
  })
})
