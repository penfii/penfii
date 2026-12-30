// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DISPLAY_DEFAULT, onDisplayChanged, readDisplay, saveDisplay, startDisplay } from './display'

const root = document.documentElement
const applied = () => ({ font: root.style.fontSize, k: root.style.getPropertyValue('--content-k'), d: root.style.getPropertyValue('--row-d') })
const otherTab = (key: string | null, newValue: string | null) => window.dispatchEvent(new StorageEvent('storage', { key, newValue }))

let stop = () => {}
beforeEach(() => {
  localStorage.clear()
  stop = startDisplay()
})
afterEach(() => {
  stop()
  vi.restoreAllMocks()
})

describe('display settings (PFI-352)', () => {
  it('sets nothing on the page by default', () => {
    expect(applied()).toEqual({ font: '', k: '', d: '' })
    expect(localStorage.length).toBe(0)
  })

  it('applies what this browser keeps at the start', () => {
    localStorage.setItem('penfii.display.ui', 'xlarge')
    localStorage.setItem('penfii.display.content', 'default')
    localStorage.setItem('penfii.display.density', 'compact')
    stop()
    stop = startDisplay()
    expect(applied()).toEqual({ font: '128.571%', k: String(14 / 18), d: '-2px' })
  })

  it('keeps a chosen content size at the same pixels whatever the interface size', () => {
    saveDisplay({ content: 'large' })
    for (const [ui, px] of [['small', 13], ['default', 14], ['large', 16], ['xlarge', 18]] as const) {
      saveDisplay({ ui })
      const k = Number(root.style.getPropertyValue('--content-k') || 1)
      expect(px * k).toBeCloseTo(16)
    }
    saveDisplay({ content: 'match' })
    expect(applied().k).toBe('')
  })

  it('stores no default and reads an unknown value as the default', () => {
    saveDisplay({ density: 'comfortable' })
    expect(localStorage.getItem('penfii.display.density')).toBe('comfortable')
    saveDisplay({ density: 'default' })
    expect(localStorage.getItem('penfii.display.density')).toBeNull()
    localStorage.setItem('penfii.display.ui', 'huge')
    stop()
    stop = startDisplay()
    expect(readDisplay()).toEqual(DISPLAY_DEFAULT)
  })

  it('applies a choice where storage cannot be written', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    saveDisplay({ ui: 'large' })
    saveDisplay({ density: 'compact' })
    expect(applied()).toEqual({ font: '114.286%', k: '', d: '-2px' })
    expect(readDisplay().ui).toBe('large')
  })

  it('starts with the defaults and applies a choice where storage cannot be read', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    stop()
    expect(() => { stop = startDisplay() }).not.toThrow()
    saveDisplay({ ui: 'small' })
    expect(readDisplay().ui).toBe('small')
    expect(applied().font).toBe('92.857%')
  })

  it('follows another tab and tells what measures in pixels', () => {
    const changed = vi.fn()
    const off = onDisplayChanged(changed)
    otherTab('penfii.display.ui', 'xlarge')
    expect(applied().font).toBe('128.571%')
    otherTab('penfii.theme', 'dark')
    expect(changed).toHaveBeenCalledTimes(1)
    otherTab('penfii.display.ui', null)
    expect(applied().font).toBe('')
    otherTab('penfii.display.density', 'compact')
    otherTab(null, null)
    expect(readDisplay()).toEqual(DISPLAY_DEFAULT)
    off()
  })
})
