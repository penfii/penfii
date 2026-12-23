// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { claimTab } from '../../app/tabDrafts'
import { discardNewDocDraft, findNewDocDraft, legacyDraftText, oldNewDocKey, readNewDocDraft, takeNewDocDraft, writeNewDocDraft } from './newDocDraft'

const KEY = 'penfii.doc.newDraft.v1:u1:w:me'
beforeEach(() => {
  sessionStorage.setItem('penfii.tab.id', 'me')
  return claimTab()
})
afterEach(() => localStorage.clear())

describe('new document draft', () => {
  it('keeps exact Markdown, a timestamp and one draft per person and workspace in a tab', () => {
    const markdown = ' **hello**  \n\n'
    expect(writeNewDocDraft('u1', 'w', { title: '노트', markdown })).toBe(true)
    expect(readNewDocDraft('u1', 'w')).toEqual({ v: 2, title: '노트', markdown, savedAt: expect.any(Number) })
    expect(readNewDocDraft('u2', 'w')).toBeNull()
    expect(readNewDocDraft('u1', 'other')).toBeNull()
  })

  it('reads a legacy draft as plain text without rewriting the original', () => {
    const content = { schema: 'penfii.doc', version: 1, blocks: [{ content: [{ text: '**old**' }] }, { content: { rows: [{ cells: [[{ text: 'table' }], [{ text: 'cell' }]] }] } }] } as const
    const raw = JSON.stringify({ title: 'Notes', content })
    localStorage.setItem(KEY, raw)
    const saved = readNewDocDraft('u1', 'w')
    expect(saved?.v).toBe(1)
    expect(saved?.v === 1 && legacyDraftText(saved.content)).toBe('**old**\ntable | cell')
    expect(localStorage.getItem(KEY)).toBe(raw)
  })

  it('removes an empty untitled draft', () => {
    writeNewDocDraft('u1', 'w', { title: '남김', markdown: 'hello' })
    expect(writeNewDocDraft('u1', 'w', { title: '  ', markdown: '' })).toBe(true)
    expect(readNewDocDraft('u1', 'w')).toBeNull()
  })

  it('does not remove a draft of the earlier version that changed after it was offered', async () => {
    const key = oldNewDocKey('u1', 'w')
    const old = (markdown: string) => JSON.stringify({ v: 2, title: 'Old', markdown, savedAt: 1 })
    localStorage.setItem(key, old('a'))
    const found = await findNewDocDraft('u1', 'w')
    expect(found?.from).toBe('old')
    localStorage.setItem(key, old('typed on in the old tab'))
    expect(await discardNewDocDraft('u1', 'w', found!)).toBe(false)
    expect(localStorage.getItem(key)).toBe(old('typed on in the old tab'))
  })

  it('leaves the old keys where they are and takes nothing when storage refuses the write', async () => {
    const key = oldNewDocKey('u1', 'w')
    const raw = JSON.stringify({ v: 2, title: 'Old', markdown: 'a', savedAt: 1 })
    localStorage.setItem(key, raw)
    const found = await findNewDocDraft('u1', 'w')
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    expect(await takeNewDocDraft('u1', 'w', found!)).toBe(false)
    full.mockRestore()
    expect(localStorage.getItem(key)).toBe(raw)
    expect(readNewDocDraft('u1', 'w')).toBeNull()
  })
})
