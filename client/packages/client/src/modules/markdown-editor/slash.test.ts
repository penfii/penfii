import { describe, expect, it } from 'vitest'
import { runFormat, type FormatLabels } from './format'
import { SHORTCUTS } from './shortcuts'
import { initials, slashHint, SLASH_ITEMS, slashRows } from './slash'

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

describe('slash hints (PFI-125)', () => {
  const words = { text: 'TEXT', title: 'TITLE' }
  const labels: FormatLabels = { bold: 'TEXT', italic: 'TEXT', strike: 'TEXT', code: 'TEXT', link: 'TITLE', url: 'URL', column: 'Column', heading: 'TEXT' }
  const formats = SLASH_ITEMS.flatMap((item) => (item.action.type === 'format' ? [{ item, command: item.action.command }] : []))

  it('shows the Markdown that runFormat really writes for each format entry', () => {
    for (const { item, command } of formats) {
      const written = runFormat(command, { value: '', start: 0, end: 0 }, labels).value
      const shown = slashHint(item, words).syntax
      expect(shown, item.id).toBeTruthy()
      if (['bold', 'italic', 'strike', 'inlineCode', 'link'].includes(item.id)) expect(written, item.id).toBe(shown)
      else if (item.id === 'table') expect(written.split('\n')[1], item.id).toContain(shown)
      else expect(written.startsWith(/^(h\d|bullet|ordered|task|quote)$/.test(item.id) ? `${shown} ` : shown!), item.id).toBe(true)
    }
  })
  it('shows the chord of the key binding, and none where there is no binding', () => {
    for (const { item, command } of formats) {
      const bound = SHORTCUTS.find((entry) => entry.command.kind === command.kind)
      const shortcut = slashHint(item, words, false).shortcut
      if (bound) expect(shortcut, item.id).toBe(bound.chord.replace('Mod', 'Ctrl').replace('-', '+').replace(/-/g, '+').replace(/\+(.)$/, (_, k: string) => `+${k.toUpperCase()}`))
      else expect(shortcut, item.id).toBeUndefined()
    }
    expect(slashHint(SLASH_ITEMS.find((item) => item.id === 'bold')!, words, true).shortcut).toBe('Cmd+B')
    expect(slashHint(SLASH_ITEMS.find((item) => item.id === 'strike')!, words, false).shortcut).toBe('Ctrl+Shift+S')
  })
  it('gives the pickers their typing character and a file or a template nothing', () => {
    const hint = (id: string) => slashHint(SLASH_ITEMS.find((item) => item.id === id)!, words)
    expect(hint('reference')).toEqual({ syntax: '@', shortcut: undefined })
    expect(hint('emoji')).toEqual({ syntax: ':', shortcut: undefined })
    expect(hint('file')).toEqual({ syntax: undefined, shortcut: undefined })
    expect(hint('template')).toEqual({ syntax: undefined, shortcut: undefined })
  })
})
