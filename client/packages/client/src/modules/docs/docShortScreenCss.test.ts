import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-1-R-6: at 400% zoom (360×225) the Doc's sticky bars covered nearly the whole window.
const rules = (file: string) => /@media \(max-height: 480px\)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/.exec(readFileSync(join(__dirname, file), 'utf8'))?.[1] ?? ''

describe('a Doc on a very short window', () => {
  it('lets the page bar, the draft bar and the editor tools scroll away', () => {
    expect(rules('knowledge.css')).toMatch(/\.doc-topbar,\s*\.doc-draft-bar\s*\{\s*position:\s*static/)
    expect(rules('docReading.css')).toMatch(/\.doc-markdown-editor \.md-top\s*\{\s*position:\s*static/)
  })
})
