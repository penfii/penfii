// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NAV_MIN, NAV_WIDTH_KEY, THREAD_WIDTH_KEY, TICKET_MIN, TICKET_WIDTH_KEY } from './paneWidth'
import { usePaneWidth } from './usePaneWidth'

function setViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  act(() => {
    window.dispatchEvent(new Event('resize'))
  })
}

const press = (clientX: number, timeStamp: number) =>
  ({ clientX, timeStamp, pointerId: 1, preventDefault() {} }) as unknown as ReactPointerEvent<HTMLElement>
function pointer(type: string, clientX: number) {
  const event = new Event(type) as Event & { clientX: number; pointerId: number }
  Object.assign(event, { clientX, pointerId: 1 })
  act(() => {
    window.dispatchEvent(event)
  })
}

const thread = () => renderHook(() => usePaneWidth('thread', { threadOpen: true, panel: null }))

beforeEach(() => {
  localStorage.clear()
  setViewport(1024)
})
afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('thread width', () => {
  it('shows a smaller stored width at 280 without rewriting it, and 420 as the default', () => {
    setViewport(1920)
    localStorage.setItem(THREAD_WIDTH_KEY, '100')
    const small = thread()
    expect(small.result.current.width).toBe(280)
    expect(small.result.current.min).toBe(280)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('100')
    small.unmount()
    localStorage.setItem(THREAD_WIDTH_KEY, '420')
    expect(thread().result.current).toMatchObject({ width: 798, unset: true })
  })

  it('stops a drag at 280 above the closing edge', () => {
    setViewport(1920)
    localStorage.setItem(THREAD_WIDTH_KEY, '500')
    const { result } = thread()
    expect(result.current).toMatchObject({ width: 500, unset: false })
    act(() => result.current.beginDrag(press(1_000, 1_000), -1))
    pointer('pointermove', 1_350)
    pointer('pointerup', 1_350)
    expect(result.current.width).toBe(280)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('280')
  })

  it('takes half of what is beside it while the person has not set a width, keeping the main column at 640', () => {
    const { result } = thread()
    // 1024 - rail 76 - "Show sidebar" strip 24 - main 640.
    expect(result.current.width).toBe(284)
    expect(result.current.unset).toBe(true)
    setViewport(1280)
    expect(result.current.width).toBe(540)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBeNull()
  })

  it('keeps a stored width as it is (the main column scrolls sideways instead)', () => {
    localStorage.setItem(THREAD_WIDTH_KEY, '440')
    const { result } = thread()
    expect(result.current.width).toBe(440)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('440')
  })

  it('takes a stored 420 for the default it is (earlier versions stored it on a reset) and leaves it stored', () => {
    localStorage.setItem(THREAD_WIDTH_KEY, '420')
    const { result } = thread()
    expect(result.current.width).toBe(284)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('420')
  })

  it('stores nothing for a press without a move, and drags from the width on screen', () => {
    const { result } = thread()
    act(() => result.current.beginDrag(press(500, 1_000), -1))
    pointer('pointerup', 500)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBeNull()
    act(() => result.current.beginDrag(press(500, 5_000), -1))
    pointer('pointermove', 490)
    pointer('pointerup', 490)
    expect(result.current.width).toBe(294)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('294')
  })

  it('goes back to the fitted default and forgets the stored width after a second press', () => {
    localStorage.setItem(THREAD_WIDTH_KEY, '600')
    const { result } = thread()
    expect(result.current.width).toBe(600)
    act(() => result.current.beginDrag(press(500, 1_000), -1))
    pointer('pointerup', 500)
    act(() => result.current.beginDrag(press(500, 1_200), -1))
    expect(result.current.width).toBe(284)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBeNull()
  })

  it('moves a key step from the width on screen and remembers it', () => {
    const { result } = thread()
    act(() => result.current.nudge(16))
    expect(result.current.width).toBe(300)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('300')
  })

  it('follows the Ticket panel beside it while that is resized, so the thread\'s handle stays in view', () => {
    setViewport(1440)
    const ticket = renderHook(() => usePaneWidth('ticket', { threadOpen: false, panel: null }))
    const { result } = renderHook(() => usePaneWidth('thread', { threadOpen: true, panel: 'ticket:a' }))
    expect(result.current.width).toBe(280)
    act(() => ticket.result.current.nudge(400))
    expect(ticket.result.current.width).toBe(880)
    // 1440 - rail 76 - strip 24 - Ticket panel 880 - 320 of the work area kept in view.
    expect(result.current.width).toBe(140)
  })
})

// PFI-089 #1: the shell's panes run on the common resize hook; what they do is pinned here (and above) so that move changes
// nothing a person sees: the stored keys, the limits, closing past the floor, a drag the browser ends, and the room.
describe('shell pane behaviour kept on the common resize hook', () => {
  it('keeps the nav under its own key, stops it at its narrowest instead of closing it, and stores that', () => {
    setViewport(1440)
    const onTooNarrow = vi.fn()
    const { result } = renderHook(() => usePaneWidth('nav', { threadOpen: false, panel: null, onTooNarrow }))
    expect(result.current.width).toBe(248)
    act(() => result.current.beginDrag(press(300, 1_000), 1))
    pointer('pointermove', 0)
    pointer('pointerup', 0)
    expect(onTooNarrow).not.toHaveBeenCalled()
    expect(result.current.width).toBe(NAV_MIN)
    expect(localStorage.getItem(NAV_WIDTH_KEY)).toBe(String(NAV_MIN))
    expect(localStorage.getItem('penfii.pane.nav')).toBeNull()
  })

  it('closes the Ticket panel past the floor, keeps the width from before and stores nothing', () => {
    setViewport(1440)
    localStorage.setItem(TICKET_WIDTH_KEY, '600')
    const onTooNarrow = vi.fn()
    const { result } = renderHook(() => usePaneWidth('ticket', { threadOpen: false, panel: null, onTooNarrow }))
    act(() => result.current.beginDrag(press(800, 1_000), -1))
    pointer('pointermove', 900)
    expect(result.current.width).toBe(500)
    pointer('pointermove', 1_400)
    expect(onTooNarrow).toHaveBeenCalledTimes(1)
    expect(result.current.width).toBe(600)
    expect(localStorage.getItem(TICKET_WIDTH_KEY)).toBe('600')
    // The drag is over: a later move does nothing.
    pointer('pointermove', 850)
    expect(result.current.width).toBe(600)
  })

  it('closes the thread past the floor even with nobody told, back at the fitted default', () => {
    const { result } = thread()
    act(() => result.current.beginDrag(press(500, 1_000), -1))
    pointer('pointermove', 1_000)
    expect(result.current.width).toBe(284)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBeNull()
  })

  it('keeps and stores the width shown when the browser ends a drag (pointer cancelled, window left)', () => {
    const { result } = thread()
    act(() => result.current.beginDrag(press(500, 1_000), -1))
    pointer('pointermove', 480)
    pointer('pointercancel', 480)
    expect(result.current.width).toBe(304)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('304')
    act(() => result.current.beginDrag(press(500, 5_000), -1))
    pointer('pointermove', 490)
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(result.current.width).toBe(314)
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('314')
    pointer('pointermove', 400)
    expect(result.current.width).toBe(314)
  })

  it('tells the page each width the person sets, and nothing for a press without a move or a reset', () => {
    const onUserResize = vi.fn()
    const { result } = renderHook(() => usePaneWidth('thread', { threadOpen: true, panel: null, onUserResize }))
    act(() => result.current.beginDrag(press(500, 1_000), -1))
    pointer('pointerup', 500)
    act(() => result.current.beginDrag(press(500, 1_200), -1))
    expect(onUserResize).not.toHaveBeenCalled()
    act(() => result.current.beginDrag(press(500, 5_000), -1))
    pointer('pointermove', 490)
    pointer('pointerup', 480)
    act(() => result.current.nudge(-16))
    expect(onUserResize.mock.calls.map(([width]) => width as number)).toEqual([294, 304, 288])
  })

  it('gives the thread a usable 120 px, not its close-button floor, when the Ticket panel beside it leaves no room', () => {
    setViewport(1181)
    const ticket = renderHook(() => usePaneWidth('ticket', { threadOpen: false, panel: null }))
    const { result } = renderHook(() => usePaneWidth('thread', { threadOpen: true, panel: 'ticket:a' }))
    act(() => ticket.result.current.nudge(10_000))
    expect(ticket.result.current.width).toBe(761)
    expect(result.current.width).toBe(120)
    expect(result.current.max).toBe(120)
    expect(TICKET_MIN).toBeLessThan(120)
  })

  it('takes the room again when the Detail Panel opens or closes, without a window resize', () => {
    setViewport(1440)
    const { result, rerender } = renderHook(({ panel }: { panel: string | null }) => usePaneWidth('thread', { threadOpen: true, panel }), {
      initialProps: { panel: null as string | null },
    })
    expect(result.current.width).toBe(670)
    rerender({ panel: 'ticket:a' })
    expect(result.current.width).toBe(280)
    rerender({ panel: null })
    expect(result.current.width).toBe(670)
  })

  it('takes the room again for a width the person set when the Detail Panel opens', () => {
    setViewport(1440)
    localStorage.setItem(THREAD_WIDTH_KEY, '600')
    const { result, rerender } = renderHook(({ panel }: { panel: string | null }) => usePaneWidth('thread', { threadOpen: true, panel }), {
      initialProps: { panel: null as string | null },
    })
    expect(result.current.width).toBe(600)
    rerender({ panel: 'ticket:a' })
    expect(result.current.width).toBe(540)
  })

  it('shows the width a drag reaches, also where the nav steps aside only for a wider thread', () => {
    setViewport(1440)
    const { result } = thread()
    act(() => result.current.beginDrag(press(1_000, 1_000), -1))
    const seen: number[] = []
    for (const x of [900, 800, 700, 600, 500]) {
      pointer('pointermove', x)
      seen.push(result.current.width)
    }
    pointer('pointerup', 500)
    expect(seen).toEqual([770, 870, 970, 1020, 1020])
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('1020')
  })

  it('reports the widest width the room allows for each pane', () => {
    setViewport(1024)
    expect(renderHook(() => usePaneWidth('nav', { threadOpen: false, panel: null })).result.current.max).toBe(308)
    expect(renderHook(() => usePaneWidth('ticket', { threadOpen: false, panel: null })).result.current.max).toBe(948)
    expect(renderHook(() => usePaneWidth('thread', { threadOpen: true, panel: 'ticket:a' })).result.current.max).toBe(604)
  })
})

