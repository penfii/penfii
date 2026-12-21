import { describe, expect, it } from 'vitest'
import { MAX_CANVAS_PIXELS, MAX_SCALE, MIN_SCALE, clampPage, clampScale, columnOf, fitScale, keptPages, outputRatio, pageInView, percent } from './layout'

describe('PDF viewer arithmetic', () => {
  it('keeps the page number and the scale inside their limits', () => {
    expect(clampPage(0, 12)).toBe(1)
    expect(clampPage(13, 12)).toBe(12)
    expect(clampPage(5.4, 12)).toBe(5)
    expect(clampPage(Number.NaN, 12)).toBe(1)
    expect(clampPage(3, 0)).toBe(1)
    expect(clampScale(0.01)).toBe(MIN_SCALE)
    expect(clampScale(99)).toBe(MAX_SCALE)
  })

  it('fits the width of a phone and the whole page of a desktop', () => {
    const page = { width: 600, height: 800 }
    const view = { width: 400, height: 900 }
    expect(fitScale('width', page, view, 0)).toBeCloseTo(400 / 600)
    // Width would need 400/600 and the height 900/800: the page-fit takes the smaller.
    expect(fitScale('page', page, view, 0)).toBeCloseTo(400 / 600)
    expect(fitScale('page', page, { width: 1200, height: 500 }, 0)).toBeCloseTo(500 / 800)
    expect(fitScale('width', page, { width: 1200, height: 500 }, 0)).toBeCloseTo(2)
    expect(fitScale('width', page, { width: 0, height: 0 })).toBe(MIN_SCALE)
  })

  it('lays the pages out in one column and finds the page that is most in view', () => {
    const heights = [100, 100, 300, 100]
    const { tops, height } = columnOf(heights, 10)
    expect(tops).toEqual([10, 120, 230, 540])
    expect(height).toBe(650)
    expect(pageInView(tops, heights, 0, 150)).toBe(1)
    expect(pageInView(tops, heights, 100, 150)).toBe(2)
    expect(pageInView(tops, heights, 200, 150)).toBe(3)
    expect(pageInView(tops, heights, 500, 150)).toBe(4)
  })

  it('keeps the visible pages and one more on each side, and nothing else', () => {
    const heights = Array.from({ length: 20 }, () => 100)
    const { tops } = columnOf(heights, 10)
    expect(keptPages(tops, heights, 0, 100)).toEqual([1, 2])
    expect(keptPages(tops, heights, 1000, 250)).toEqual([9, 13])
    expect(keptPages(tops, heights, 100_000, 250)).toEqual([1, 2])
    expect(keptPages(tops, heights, 2150, 250, 0)).toEqual([20, 20])
  })

  it('lowers the pixel ratio of a very large page so its canvas stays small, never below half', () => {
    expect(outputRatio({ width: 600, height: 800 }, 2)).toBe(2)
    const ratio = outputRatio({ width: 6000, height: 8000 }, 3)
    expect(ratio).toBeLessThan(1)
    expect(6000 * ratio * 8000 * ratio).toBeLessThanOrEqual(MAX_CANVAS_PIXELS * 1.001)
    expect(outputRatio({ width: 60000, height: 80000 }, 3)).toBe(0.5)
    expect(outputRatio({ width: 600, height: 800 }, 0)).toBe(1)
  })

  it('says a percentage only when the total is known', () => {
    expect(percent(50, 200)).toBe(25)
    expect(percent(500, 200)).toBe(100)
    expect(percent(50, null)).toBeNull()
    expect(percent(50, 0)).toBeNull()
  })
})
