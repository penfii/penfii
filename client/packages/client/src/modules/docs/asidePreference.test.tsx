import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { asideKey, readAsideCollapsed, useAsideCollapsed } from './asidePreference'

afterEach(() => window.localStorage.clear())

describe('the info panel preference', () => {
  it('is kept per person in this browser and starts open', () => {
    const a = renderHook(() => useAsideCollapsed('a'))
    const b = renderHook(() => useAsideCollapsed('b'))
    expect(a.result.current[0]).toBe(false)
    act(() => a.result.current[1](true))
    expect(a.result.current[0]).toBe(true)
    expect(b.result.current[0]).toBe(false)
    expect(window.localStorage.getItem(asideKey('a'))).toBe('1')
    expect(readAsideCollapsed('b')).toBe(false)
  })

  it('is restored by a new page view and can be opened again', () => {
    window.localStorage.setItem(asideKey('a'), '1')
    const again = renderHook(() => useAsideCollapsed('a'))
    expect(again.result.current[0]).toBe(true)
    act(() => again.result.current[1](false))
    expect(readAsideCollapsed('a')).toBe(false)
    expect(window.localStorage.getItem(asideKey('a'))).toBeNull()
  })
})
