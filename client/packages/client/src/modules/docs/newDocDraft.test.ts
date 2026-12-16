// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { legacyDraftText, newDocDraftKey, readNewDocDraft, writeNewDocDraft } from './newDocDraft'

afterEach(() => localStorage.clear())

describe('new document draft', () => {
  it('keeps exact Markdown, a timestamp and one draft per person and workspace', () => {
    const markdown = ' **hello**  \n\n'
    expect(writeNewDocDraft('u1', 'w', { title: '노트', markdown })).toBe(true)
    expect(readNewDocDraft('u1', 'w')).toEqual({ v: 2, title: '노트', markdown, savedAt: expect.any(Number) })
    expect(readNewDocDraft('u2', 'w')).toBeNull()
    expect(readNewDocDraft('u1', 'other')).toBeNull()
  })

  it('reads a legacy draft as plain text without rewriting the original', () => {
    const content = { schema: 'penfii.doc', version: 1, blocks: [{ content: [{ text: '**old**' }] }, { content: { rows: [{ cells: [[{ text: 'table' }], [{ text: 'cell' }]] }] } }] } as const
    const raw = JSON.stringify({ title: 'Notes', content })
    localStorage.setItem(newDocDraftKey('u1', 'w'), raw)
    const saved = readNewDocDraft('u1', 'w')
    expect(saved?.v).toBe(1)
    expect(saved?.v === 1 && legacyDraftText(saved.content)).toBe('**old**\ntable | cell')
    expect(localStorage.getItem(newDocDraftKey('u1', 'w'))).toBe(raw)
  })

  it('removes an empty untitled draft', () => {
    writeNewDocDraft('u1', 'w', { title: '남김', markdown: 'hello' })
    expect(writeNewDocDraft('u1', 'w', { title: '  ', markdown: '' })).toBe(true)
    expect(readNewDocDraft('u1', 'w')).toBeNull()
  })
})
