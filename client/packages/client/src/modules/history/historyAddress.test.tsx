import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { stepBeforeLinkedHistory, useHistoryAddress } from './historyAddress'

afterEach(cleanup)

/** A person who came from `/before` to the page. */
function visit(at = '/page') {
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={['/before', at]}>{children}</MemoryRouter>
  return renderHook(() => ({ address: useHistoryAddress(), location: useLocation(), navigate: useNavigate() }), { wrapper })
}
const where = (view: ReturnType<typeof visit>) => `${view.result.current.location.pathname}${view.result.current.location.search}`

describe('closing a history window (PFI-348)', () => {
  it('takes one step back however often it is asked at once, as by a double click', () => {
    const view = visit()
    act(() => view.result.current.address.open())
    act(() => {
      view.result.current.address.close()
      view.result.current.address.close()
    })
    expect(where(view)).toBe('/page')
  })

  it('does nothing when asked late, after the window was closed', () => {
    const view = visit()
    act(() => view.result.current.address.open())
    // What the answer of a restore still holds.
    const held = view.result.current.address.close
    act(() => view.result.current.address.close())
    act(() => held())
    expect(where(view)).toBe('/page')
  })

  it('does nothing when asked after Back closed the window', () => {
    const view = visit()
    act(() => view.result.current.address.open())
    const held = view.result.current.address.close
    act(() => void view.result.current.navigate(-1))
    act(() => held())
    expect(where(view)).toBe('/page')
  })

  it('closes a window opened by a link without leaving, and again one opened afterwards', () => {
    const view = visit('/page?history=2')
    act(() => view.result.current.address.close())
    expect(where(view)).toBe('/page')
    act(() => view.result.current.address.open())
    act(() => view.result.current.address.close())
    expect(where(view)).toBe('/page')
    expect(view.result.current.address.record).toBeNull()
  })
})

describe('a page opened on a history link (PFI-347)', () => {
  const linked = 'https://penfii.test/w/w/docs?doc=d1&history=3&compare=2#part'
  const stack = (state: unknown = null) => {
    const calls: Array<[string, unknown, string]> = []
    const history = {
      state,
      replaceState: (given: unknown, _: string, url: URL) => { calls.push(['replace', given, url.href]) },
      pushState: (given: unknown, _: string, url: URL) => { calls.push(['push', given, url.href]) },
    }
    return { history: history as unknown as History, calls }
  }

  it('puts the page without the window under it, keeping the rest of the address', () => {
    const { history, calls } = stack()
    stepBeforeLinkedHistory(history, linked)
    expect(calls.map(([how, , url]) => [how, url])).toEqual([['replace', 'https://penfii.test/w/w/docs?doc=d1#part'], ['push', linked]])
    expect(calls[1]![1]).toMatchObject({ usr: { historyOpened: true, historyLinked: true } })
  })

  it.each([
    ['an entry that has its state (a reload, Forward)', { idx: 1 }, linked],
    ['an address without a window', null, 'https://penfii.test/w/w/docs?doc=d1'],
  ])('leaves %s alone', (_, state, address) => {
    const { history, calls } = stack(state)
    stepBeforeLinkedHistory(history, address)
    expect(calls).toEqual([])
  })
})
