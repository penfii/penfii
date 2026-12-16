// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { useCallback, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useFollowScroll } from './scroll'

class TestResizeObserver {
  static latest: TestResizeObserver | null = null
  readonly targets: Element[] = []
  constructor(private readonly callback: ResizeObserverCallback) {
    TestResizeObserver.latest = this
  }
  observe(target: Element) { this.targets.push(target) }
  disconnect() {}
  deliver() {
    this.callback([], this as unknown as ResizeObserver)
  }
}

function FollowProbe({ initialize }: { initialize: (element: HTMLDivElement) => void }) {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const attach = useCallback((element: HTMLDivElement | null) => {
    if (element) initialize(element)
    setScroller(element)
  }, [initialize])
  useFollowScroll(scroller, 0, 'conversation')
  return <div ref={attach}><div /></div>
}

function setMetrics(element: HTMLDivElement, metrics: { width: number; height: number; contentHeight: number }) {
  let scrollTop = metrics.contentHeight - metrics.height
  Object.defineProperties(element, {
    clientWidth: { configurable: true, get: () => metrics.width },
    clientHeight: { configurable: true, get: () => metrics.height },
    scrollHeight: { configurable: true, get: () => metrics.contentHeight },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = Math.min(value, metrics.contentHeight - metrics.height) },
    },
  })
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  TestResizeObserver.latest = null
})

describe('conversation follow scroll', () => {
  it('keeps the bottom anchored when the composer changes the scroller height', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const metrics = { width: 360, height: 200, contentHeight: 1000 }
    let scroller: HTMLDivElement | null = null
    render(<FollowProbe initialize={(element) => { scroller = element; setMetrics(element, metrics) }} />)
    expect(scroller).not.toBeNull()
    expect(TestResizeObserver.latest).not.toBeNull()

    metrics.height = 100
    act(() => { scroller!.dispatchEvent(new Event('scroll')) })
    act(() => TestResizeObserver.latest!.deliver())

    expect(scroller!.scrollTop).toBe(900)
  })

  it('keeps the bottom anchored when a rendered message grows without changing the scroller box', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const metrics = { width: 360, height: 200, contentHeight: 1000 }
    let scroller: HTMLDivElement | null = null
    render(<FollowProbe initialize={(element) => { scroller = element; setMetrics(element, metrics) }} />)
    expect(scroller).not.toBeNull()
    expect(TestResizeObserver.latest!.targets).toContain(scroller!.firstElementChild)

    metrics.contentHeight = 1100
    act(() => { scroller!.dispatchEvent(new Event('scroll')) })
    act(() => TestResizeObserver.latest!.deliver())

    expect(scroller!.scrollTop).toBe(900)
  })

  it('keeps the bottom anchored when a width and height change re-wrap messages', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const metrics = { width: 360, height: 200, contentHeight: 1000 }
    let scroller: HTMLDivElement | null = null
    render(<FollowProbe initialize={(element) => { scroller = element; setMetrics(element, metrics) }} />)
    expect(scroller).not.toBeNull()

    metrics.width = 250
    metrics.height = 170
    metrics.contentHeight = 1200
    act(() => { scroller!.dispatchEvent(new Event('scroll')) })
    act(() => TestResizeObserver.latest!.deliver())

    expect(scroller!.scrollTop).toBe(1030)
  })
})
