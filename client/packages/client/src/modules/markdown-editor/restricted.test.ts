import { describe, expect, it } from 'vitest'
import { decodeDraft, encodeDraft } from './draft'
import { fileMarkdown, isUuid, referenceMarkdown } from './references'
import { dropStaleRestricted, hasRestricted, restrictedCount, restrictedRanges, snapSelection, tokenAtCaret } from './restricted'

const T1 = '[restricted](penfii:restricted/AbC123_-xyz)'
const T2 = '![restricted](penfii:restricted/Zz9Zz9Zz9)'
const ID = '0A1B2C3D-0000-4000-8000-00000000A11C'

describe('restricted tokens', () => {
  it('finds both the link and the image form, and tells the host to send expectedRevision', () => {
    const text = `a ${T1} b ${T2}`
    expect(restrictedRanges(text)).toEqual([{ from: 2, to: 2 + T1.length }, { from: 2 + T1.length + 3, to: 2 + T1.length + 3 + T2.length }])
    expect(hasRestricted(text)).toBe(true)
    expect(restrictedCount(text)).toBe(2)
    expect(hasRestricted('[restricted](https://x)')).toBe(false)
    expect(hasRestricted('`[restricted](penfii:restricted/abcdefgh)`')).toBe(true) // conservative: the server decides what is code
    expect(hasRestricted('plain')).toBe(false)
  })
  it('does not take a user link or a longer-than-allowed token for one', () => {
    expect(hasRestricted(`[@](penfii:user/${ID})`)).toBe(false)
    expect(hasRestricted(`[restricted](penfii:restricted/${'a'.repeat(65)})`)).toBe(false)
    expect(hasRestricted('[restricted](penfii:restricted/short)')).toBe(false) // the server issues 8 to 64 characters
  })
  it('snaps a caret to the nearer edge (the direction on a tie) and a range to whole tokens', () => {
    const text = `a ${T1} b`
    const to = 2 + T1.length
    expect(snapSelection(text, 4, 4)).toEqual({ start: 2, end: 2 })
    expect(snapSelection(text, to - 2, to - 2)).toEqual({ start: to, end: to })
    // A token of even length has a middle: the direction of travel decides.
    const even = '[restricted](penfii:restricted/abcdefgh)'
    expect(even.length % 2).toBe(0)
    const middle = 2 + even.length / 2
    expect(snapSelection(`a ${even} b`, middle, middle, 'back').start).toBe(2)
    expect(snapSelection(`a ${even} b`, middle, middle, 'forward').start).toBe(2 + even.length)
    expect(snapSelection(text, 5, 8)).toEqual({ start: 2, end: to })
    expect(snapSelection(text, 0, 2)).toEqual({ start: 0, end: 2 })
    expect(snapSelection('no token', 3, 5)).toEqual({ start: 3, end: 5 })
  })
  it('finds the token a Backspace or Delete would cut into', () => {
    const text = `a ${T1} b`
    expect(tokenAtCaret(text, 2 + T1.length, 'back')).toEqual({ from: 2, to: 2 + T1.length })
    expect(tokenAtCaret(text, 2, 'forward')).toEqual({ from: 2, to: 2 + T1.length })
    expect(tokenAtCaret(text, 2, 'back')).toBeNull()
  })
  it('drops every old token after a stale reload and counts them; the rest of the text stays', () => {
    expect(dropStaleRestricted(`a ${T1} b ${T2} c`)).toEqual({ text: 'a  b  c', dropped: 2 })
    expect(dropStaleRestricted('nothing')).toEqual({ text: 'nothing', dropped: 0 })
  })
})

describe('reference forms (CONTRACT.md 2.2 and 3)', () => {
  it('writes the neutral label and a lower-case id, and nothing for an id the server would refuse', () => {
    expect(referenceMarkdown('USER', ID)).toBe(`[@](penfii:user/${ID.toLowerCase()})`)
    expect(referenceMarkdown('TICKET', ID)).toBe(`[#](penfii:ticket/${ID.toLowerCase()})`)
    expect(referenceMarkdown('DOC', ID)).toBe(`[doc](penfii:doc/${ID.toLowerCase()})`)
    expect(referenceMarkdown('DOC', 'nope')).toBeNull()
    expect(isUuid(ID)).toBe(true)
  })
  it('an image, video or audio is an image-form link, any other file a plain link; brackets in the name are escaped', () => {
    expect(fileMarkdown({ id: ID, name: 'a.png', kind: 'image' })).toBe(`![a.png](penfii:file/${ID.toLowerCase()})`)
    expect(fileMarkdown({ id: ID, name: 'v.mp4', kind: 'video' })?.startsWith('![')).toBe(true)
    expect(fileMarkdown({ id: ID, name: 'r[1].pdf', kind: 'file' })).toBe(`[r\\[1\\].pdf](penfii:file/${ID.toLowerCase()})`)
    expect(fileMarkdown({ id: ID, name: 'two\nlines', kind: 'file' })).toBe(`[two lines](penfii:file/${ID.toLowerCase()})`)
    expect(fileMarkdown({ id: 'x', name: 'a', kind: 'file' })).toBeNull()
  })
})

describe('drafts (v2, owned by the host)', () => {
  it('round-trips v2 text exactly, reports a v1 draft instead of reading it, and ignores junk', () => {
    const raw = encodeDraft('  keep\r\nspaces  ', new Date('2026-12-10T00:00:00Z'))
    expect(decodeDraft(raw)).toEqual({ kind: 'v2', draft: { v: 2, markdown: '  keep\r\nspaces  ', savedAt: '2026-12-10T00:00:00.000Z' } })
    expect(decodeDraft(JSON.stringify({ schema: 'penfii.richtext', content: [] })).kind).toBe('v1')
    expect(decodeDraft(JSON.stringify({ v: 2, markdown: 5 })).kind).toBe('v1')
    expect(decodeDraft('not json')).toEqual({ kind: 'none' })
    expect(decodeDraft(null)).toEqual({ kind: 'none' })
  })
})
