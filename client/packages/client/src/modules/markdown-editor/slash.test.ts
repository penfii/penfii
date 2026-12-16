import { describe, expect, it } from 'vitest'
import { initials, slashRows } from './slash'

const all = { files: true, mentions: true, emoji: true, templates: true }
const ids = (query: string, available = all) => slashRows(query, available).map((row) => row.item.id)

describe('slash search', () => {
  it('finds entries by English and Korean names, and by Korean initials', () => {
    expect(ids('tab')[0]).toBe('table')
    expect(ids('표')[0]).toBe('table')
    expect(ids('ㅍ')).toContain('table')
    expect(ids('체크')[0]).toBe('task')
    expect(ids('ㅊㅋ')).toContain('task')
    expect(ids('코드')[0]).toBe('code')
    expect(ids('mer')[0]).toBe('mermaid')
    expect(ids('zzzz')).toEqual([])
  })
  it('lists everything for a bare slash, headings first', () => {
    expect(ids('').length).toBeGreaterThan(15)
    expect(ids('')[0]).toBe('h1')
  })
  it('leaves out entries whose provider is missing', () => {
    const none = { files: false, mentions: false, emoji: false, templates: false }
    for (const gone of ['file', 'reference', 'emoji', 'template']) expect(ids('', none)).not.toContain(gone)
    expect(ids('template')).toContain('template')
    expect(ids('template', none)).toEqual([])
  })
  it('reads the argument: table rows x cols (bounded), code language, mermaid example', () => {
    const table = slashRows('table 4x2', all)[0]!
    expect(table.action).toEqual({ type: 'format', command: { kind: 'table', rows: 4, cols: 2 } })
    expect(slashRows('표 99x99', all)[0]!.action).toEqual({ type: 'format', command: { kind: 'table', rows: 20, cols: 10 } })
    expect(slashRows('table', all)[0]!.action).toEqual({ type: 'format', command: { kind: 'table' } })
    expect(slashRows('code ts', all)[0]!.action).toEqual({ type: 'format', command: { kind: 'codeBlock', language: 'ts' } })
    expect(slashRows('code plain', all)[0]!.action).toEqual({ type: 'format', command: { kind: 'codeBlock', language: '' } })
    expect(slashRows('mermaid seq', all)[0]!.action).toEqual({ type: 'format', command: { kind: 'mermaid', example: 'sequence' } })
    expect(ids('bold extra')).toEqual([])
  })
  it('computes Korean initials', () => {
    expect(initials('체크리스트')).toBe('ㅊㅋㄹㅅㅌ')
  })
})
