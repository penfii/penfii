// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { headingInRide, scrollToHeading } from './DocMarkdown'

function heading(top: number) {
  const element = document.createElement('h2')
  element.getBoundingClientRect = () => ({ top, bottom: top + 30, left: 0, right: 0, width: 0, height: 30, x: 0, y: top, toJSON: () => ({}) })
  element.scrollIntoView = vi.fn()
  document.body.append(element)
  return element
}

function reducedMotion(on: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: on && query.includes('reduce'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }))
}

afterEach(() => {
  document.body.innerHTML = ''
  document.dispatchEvent(new Event('scrollend'))
  vi.unstubAllGlobals()
})

describe('scrollToHeading (L22)', () => {
  it('rides smoothly to a heading near by', () => {
    reducedMotion(false)
    const target = heading(window.innerHeight)
    scrollToHeading(target)
    expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
  })

  it('jumps at once to a heading more than about three screens away, and with reduced motion', () => {
    reducedMotion(false)
    const far = heading(window.innerHeight * 4)
    scrollToHeading(far)
    expect(far.scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'start' })
    reducedMotion(true)
    const near = heading(100)
    scrollToHeading(near)
    expect(near.scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'start' })
    expect(headingInRide()).toBeNull()
  })

  it('knows the heading asked for while the ride is on, until the scroll has ended', () => {
    reducedMotion(false)
    const target = heading(window.innerHeight)
    scrollToHeading(target)
    expect(headingInRide()).toBe(target)
    document.dispatchEvent(new Event('scrollend'))
    expect(headingInRide()).toBeNull()
  })
})
