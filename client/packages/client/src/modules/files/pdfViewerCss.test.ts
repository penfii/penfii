import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(__dirname, '../../styles.css'), 'utf8')
const tokens = readFileSync(resolve(__dirname, '../../design/tokens.css'), 'utf8')

/** The background a rule with this selector in its list gives. */
const background = (selector: string) => [...css.matchAll(/^([^{\n]+)\{([^}]*)\}/gm)]
  .filter(([, selectors]) => selectors!.split(',').map((one) => one.trim()).includes(selector))
  .map(([, , body]) => /(?:^|;)\s*background:\s*([^;]+)/.exec(body!)?.[1]?.trim())
  .filter(Boolean)

describe('the PDF viewer over the screen it was opened from', () => {
  it('has an opaque bar, toolbar and status line, in both themes', () => {
    for (const part of ['.media-viewer-bar', '.pdf-toolbar', '.pdf-status']) {
      expect(background(`.media-viewer.kind-pdf ${part}`), part).toEqual(['var(--media-bg)'])
    }
    const values = [...tokens.matchAll(/--media-bg:\s*([^;]+);/g)].map((match) => match[1])
    expect(values.length).toBeGreaterThan(0)
    for (const value of values) expect(value).toMatch(/^#[0-9a-f]{6}$/i)
  })

  it('leaves the see-through bar to images and video', () => {
    expect(background('.media-viewer-bar')).toEqual(['var(--media-bar)'])
  })
})
