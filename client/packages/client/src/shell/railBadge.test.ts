import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// L3: the rail's unread badge sits beside the icon, not over it, and its text reads on the danger fill in both themes.
const tokens = readFileSync(resolve(__dirname, '../design/tokens.css'), 'utf8')
const css = readFileSync(resolve(__dirname, '../modules/work/work.css'), 'utf8')
const rule = /\.rail-badge\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}
/** A token's value in the light (first) and dark (second) block of tokens.css. */
const token = (name: string) => [...tokens.matchAll(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`, 'g'))].map((m) => m[1]!)

describe('the rail unread badge (L3)', () => {
  it('is anchored to the right of the icon centre, not 8px from the rail edge over the icon', () => {
    expect(rule).toMatch(/left:\s*calc\(50% \+/)
    expect(rule).not.toMatch(/right:\s*8px/)
  })

  it('has at least 4.5:1 contrast between its text and its fill in the light and the dark theme', () => {
    const text = /(?:^|;)\s*color:\s*var\(--([\w-]+)\)/.exec(rule)?.[1]
    expect(text).toBeTruthy()
    const fills = token('danger')
    const texts = token(text!)
    expect(fills).toHaveLength(2)
    fills.forEach((fill, at) => expect(contrast(fill, texts[at]!)).toBeGreaterThanOrEqual(4.5))
  })
})
