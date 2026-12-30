import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const src = fileURLToPath(new URL('..', import.meta.url))
const sheets = (readdirSync(src, { recursive: true }) as string[])
  .filter((file) => file.endsWith('.css'))
  .map((file) => ({ file, css: readFileSync(join(src, file), 'utf8') }))
const lines = (pattern: RegExp) => sheets.flatMap(({ file, css }) => css.split('\n').filter((line) => pattern.test(line)).map((line) => `${file}: ${line.trim().slice(0, 100)}`))

// PFI-352: what the "Small" interface text size (13px for 14px) must not shrink.
describe('stylesheets under the display settings', () => {
  it('give a small text a floor', () => {
    expect(lines(/font-size:\s*0?\.([0-6]\d*|7|7[0-5])rem/)).toEqual([])
  })

  it('never make a 2.75rem touch target smaller than 44px', () => {
    expect(sheets.flatMap(({ file, css }) => (css.replaceAll('max(44px, 2.75rem)', '').replaceAll('var(--control-h-coarse, 2.75rem)', '').includes('2.75rem') ? [file] : []))).toEqual([])
  })
})
