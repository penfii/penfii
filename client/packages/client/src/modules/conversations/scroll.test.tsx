// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { useCallback, useLayoutEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusRow, useFollowScroll, useKeepPlace } from './scroll'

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
  // WebKit has no scroll anchoring of its own: a reader above the end must not lose their message to a re-wrap.
  it('keeps the message a reader sees first where it was when the width changes', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const metrics = { width: 360, height: 200, contentHeight: 1000 }
    const rows = { height: 100 }
    let scroller: HTMLDivElement | null = null
    render(<FollowProbe initialize={(element) => {
      scroller = element
      setMetrics(element, metrics)
      element.getBoundingClientRect = () => ({ top: 0, bottom: metrics.height }) as DOMRect
      if (element.querySelector('[data-message-id]')) return
      for (let at = 0; at < 10; at += 1) {
        const row = document.createElement('p')
        row.dataset.messageId = String(at)
        row.getBoundingClientRect = () => ({ top: at * rows.height - element.scrollTop, bottom: (at + 1) * rows.height - element.scrollTop }) as DOMRect
        element.append(row)
      }
    }} />)
    const list = scroller as unknown as HTMLDivElement
    const top = () => list.querySelector<HTMLElement>('[data-message-id="4"]')!.getBoundingClientRect().top
    list.scrollTop = 370
    act(() => { list.dispatchEvent(new Event('scroll')) })
    expect(top()).toBe(30)

    // Narrower: every row is taller, and the browser leaves the scroll position as it was.
    Object.assign(metrics, { width: 250, contentHeight: 1500 })
    rows.height = 150
    act(() => TestResizeObserver.latest!.deliver())
    expect(top()).toBe(30)
  })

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

function PageProbe({ version, initialize, onFollow }: { version: number; initialize: (element: HTMLDivElement) => void; onFollow: (follow: ReturnType<typeof useFollowScroll>) => void }) {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const attach = useCallback((element: HTMLDivElement | null) => {
    if (element) initialize(element)
    setScroller(element)
  }, [initialize])
  onFollow(useFollowScroll(scroller, version, 'conversation'))
  return <div ref={attach}><div /></div>
}

describe('a newer page loaded below the reader', () => {
  it('stays where the reader was instead of jumping to the end of the new page', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const metrics = { width: 360, height: 200, contentHeight: 1000 }
    let scroller: HTMLDivElement | null = null
    let follow: ReturnType<typeof useFollowScroll> | null = null
    const initialize = (element: HTMLDivElement) => { scroller = element; setMetrics(element, metrics) }
    const onFollow = (value: ReturnType<typeof useFollowScroll>) => { follow = value }
    const view = render(<PageProbe version={1} initialize={initialize} onFollow={onFollow} />)
    // The reader scrolled to the end of the loaded window (scrollTop 800 of 1000) and the next page is asked for.
    act(() => follow!.holdPosition())
    metrics.contentHeight = 2400
    view.rerender(<PageProbe version={2} initialize={initialize} onFollow={onFollow} />)
    act(() => TestResizeObserver.latest!.deliver())
    expect(scroller!.scrollTop).toBe(800)
  })

  it('keeps following the latest when the page asked for was empty', () => {
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const metrics = { width: 360, height: 200, contentHeight: 1000 }
    let scroller: HTMLDivElement | null = null
    let follow: ReturnType<typeof useFollowScroll> | null = null
    const initialize = (element: HTMLDivElement) => { scroller = element; setMetrics(element, metrics) }
    const onFollow = (value: ReturnType<typeof useFollowScroll>) => { follow = value }
    const view = render(<PageProbe version={1} initialize={initialize} onFollow={onFollow} />)
    act(() => follow!.holdPosition())
    act(() => follow!.releaseHold())
    // A live message arrives at the bottom.
    metrics.contentHeight = 1100
    view.rerender(<PageProbe version={2} initialize={initialize} onFollow={onFollow} />)
    expect(scroller!.scrollTop).toBe(900)
  })
})

describe('focusRow (PFI-158)', () => {
  afterEach(cleanup)

  it('puts the keyboard focus on the row of a message a link opened, and on no other', () => {
    const host = document.createElement('div')
    host.innerHTML = '<article data-message-id="a" tabindex="-1"></article><article data-message-id="b" tabindex="0"></article>'
    document.body.append(host)
    focusRow(host, 'b')
    expect(document.activeElement?.getAttribute('data-message-id')).toBe('b')
    focusRow(host, 'missing')
    expect(document.activeElement?.getAttribute('data-message-id')).toBe('b')
    host.remove()
  })
})

describe('useKeepPlace (PFI-162)', () => {
  afterEach(cleanup)

  // jsdom has no layout, so the rows are laid out by hand: `height` is what one row is tall in the density being shown.
  const state = { top: 0, height: 50 }
  const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: 0, toJSON: () => ({}) })

  function Probe({ density, onRoot }: { density: 'basic' | 'compact'; onRoot: (element: HTMLDivElement) => void }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
    const attach = useCallback((element: HTMLDivElement | null) => {
      if (element) onRoot(element)
      setScroller(element)
    }, [onRoot])
    // Declared before the hook under test: the new density's row height is in place when the hook puts the place back.
    useLayoutEffect(() => { state.height = density === 'compact' ? 30 : 50 })
    useKeepPlace(scroller, density)
    return <div ref={attach}>{['a', 'b', 'c', 'd', 'e', 'f'].map((id) => <div key={id} data-message-id={id} />)}</div>
  }

  function layOut(scroller: HTMLDivElement) {
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 100 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => state.height * 6 })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => state.top, set: (value: number) => { state.top = value } })
    scroller.getBoundingClientRect = () => box(0, 100)
    scroller.querySelectorAll<HTMLElement>('[data-message-id]').forEach((node, index) => {
      node.getBoundingClientRect = () => box(index * state.height - state.top, state.height)
    })
  }

  it('keeps the message at the top of the view where it was when the rows change height', () => {
    state.top = 70
    state.height = 50
    let root: HTMLDivElement | null = null
    const onRoot = (element: HTMLDivElement) => { root = element; layOut(element) }
    const view = render(<Probe density="basic" onRoot={onRoot} />)
    const scroller = root as unknown as HTMLDivElement
    // `b` is the first row that shows: 20 px of it are above the view's top edge.
    expect(scroller.querySelector<HTMLElement>('[data-message-id="b"]')?.getBoundingClientRect().top).toBe(-20)
    view.rerender(<Probe density="compact" onRoot={onRoot} />)
    expect(scroller.querySelector<HTMLElement>('[data-message-id="b"]')?.getBoundingClientRect().top).toBe(-20)
    expect(state.top).toBe(50)
  })

  it('stays at the end of the list when it was there', () => {
    state.height = 50
    state.top = 200
    let root: HTMLDivElement | null = null
    const onRoot = (element: HTMLDivElement) => { root = element; layOut(element) }
    const view = render(<Probe density="basic" onRoot={onRoot} />)
    expect(root).not.toBeNull()
    view.rerender(<Probe density="compact" onRoot={onRoot} />)
    expect(state.top).toBe(state.height * 6)
  })
})
