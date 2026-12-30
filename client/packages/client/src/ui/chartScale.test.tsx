import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { DISPLAY_DEFAULT, saveDisplay } from '../design/display'
import { useChartScale } from './chartScale'

afterEach(() => saveDisplay(DISPLAY_DEFAULT))

describe('useChartScale', () => {
  it('follows the interface text size of Settings without a window resize (PFI-352)', () => {
    const { result } = renderHook(() => useChartScale())
    expect(result.current).toBe(1)
    act(() => saveDisplay({ ui: 'xlarge' }))
    expect(result.current).toBeCloseTo(1.286, 2)
  })
})
