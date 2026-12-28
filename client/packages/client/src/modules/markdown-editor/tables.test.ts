import { describe, expect, it } from 'vitest'
import { emptyTrailingRow, followArmed, removeRow, restoreRow, tableEnter, tableTab, type ArmedRow } from './tables'

const TABLE = '| 이름 | 상태 |\n| --- | --- |\n| 유나 | 완료 |'
const at = (value: string, caret: number) => ({ value, start: caret, end: caret })
const cell = (value: string, text: string) => ({ start: value.indexOf(text), end: value.indexOf(text) + text.length })

describe('moving through a table with Tab (CC-08)', () => {
  it('Tab selects the next cell, past the delimiter row; Shift+Tab the one before', () => {
    expect(tableTab(at(TABLE, 3), false)).toEqual({ value: TABLE, ...cell(TABLE, '상태') })
    expect(tableTab(at(TABLE, TABLE.indexOf('상태') + 1), false)).toEqual({ value: TABLE, ...cell(TABLE, '유나') })
    expect(tableTab(at(TABLE, TABLE.indexOf('유나')), true)).toEqual({ value: TABLE, ...cell(TABLE, '상태') })
  })

  it('Tab in the last cell adds a row and goes to its first cell', () => {
    const next = tableTab(at(TABLE, TABLE.length - 3), false)!
    expect(next.value).toBe(`${TABLE}\n|  |  |`)
    expect(next.start).toBe(TABLE.length + 3)
    expect(next.end).toBe(next.start)
  })

  it('is no table job on a line that is not in a table, in the first cell for Shift+Tab, or in code', () => {
    expect(tableTab(at('| a | b |', 2), false)).toBeNull()
    expect(tableTab(at(TABLE, 2), true)).toBeNull()
    expect(tableTab(at(`\`\`\`\n${TABLE}\n\`\`\``, 6), false)).toBeNull()
  })

  it('an escaped bar is part of the cell', () => {
    const table = '| a \\| b | c |\n| --- | --- |'
    expect(tableTab(at(table, 2), false)).toEqual({ value: table, ...cell(table, 'c') })
  })
})

describe('Enter in a table (CC-08)', () => {
  it('at the end of the last row adds a row; on an empty last row it ends the table', () => {
    const added = tableEnter(at(TABLE, TABLE.length))!
    expect(added.value).toBe(`${TABLE}\n|  |  |`)
    expect(added.start).toBe(TABLE.length + 3)
    const ended = tableEnter(at(added.value, added.value.length))!
    expect(ended.value).toBe(`${TABLE}\n\n`)
    expect(ended.start).toBe(ended.value.length)
  })

  it('Enter twice from the end of the last row leaves the table, the caret being where the first Enter put it (UI-2-A-6)', () => {
    const added = tableEnter(at(TABLE, TABLE.length))!
    const ended = tableEnter(at(added.value, added.start))!
    expect(ended.value).toBe(`${TABLE}\n\n`)
    expect(ended.start).toBe(ended.value.length)
  })

  it('anywhere else Enter is a newline as before', () => {
    expect(tableEnter(at(TABLE, 3))).toBeNull()
    expect(tableEnter(at(TABLE, TABLE.indexOf('\n')))).toBeNull()
  })
})

describe('the empty last row the add-row tool wrote (PFI-109)', () => {
  const ROW = '|  |  |'
  const added = () => {
    const next = tableTab(at(TABLE, TABLE.length - 3), false)!
    return { value: next.value, armed: { offset: next.added!, text: ROW } as ArmedRow }
  }

  it('both add-row paths say where the row they wrote starts; moving between cells says nothing', () => {
    expect(tableTab(at(TABLE, TABLE.length - 3), false)!.added).toBe(TABLE.length + 1)
    expect(tableEnter(at(TABLE, TABLE.length))!.added).toBe(TABLE.length + 1)
    expect(tableTab(at(TABLE, 3), false)!.added).toBeUndefined()
    expect(tableEnter(at(`${TABLE}\n${ROW}`, TABLE.length + 1 + ROW.length))!.added).toBeUndefined()
  })

  it('is offered only while it is exactly what the tool wrote, last in its table', () => {
    const { value, armed } = added()
    expect(emptyTrailingRow(value, armed)).toEqual({ from: armed.offset, to: armed.offset + ROW.length })
    // anything typed in it, even a space, and it is the person's row
    expect(emptyTrailingRow(value.replace(ROW, '| a |  |'), armed)).toBeNull()
    expect(emptyTrailingRow(value.replace(ROW, '|   |  |'), armed)).toBeNull()
    // not last any more, or not at the offset any more
    expect(emptyTrailingRow(`${value}\n| x | y |`, armed)).toBeNull()
    expect(emptyTrailingRow(`#\n${value}`, armed)).toBeNull()
    // the header, the delimiter and a middle row are never targets, even when they look empty
    const middle = '| a | b |\n| --- | --- |\n|  |  |\n| c | d |'
    expect(emptyTrailingRow(middle, { offset: middle.indexOf('|  |  |'), text: ROW })).toBeNull()
    expect(emptyTrailingRow('|  |  |\n| --- | --- |\n| c | d |', { offset: 0, text: ROW })).toBeNull()
    // a row in a code fence, or one under a table that has no delimiter row
    expect(emptyTrailingRow('```\n| a | b |\n| --- | --- |\n|  |  |\n```', { offset: 28, text: ROW })).toBeNull()
    expect(emptyTrailingRow('| a | b |\n|  |  |', { offset: 10, text: ROW })).toBeNull()
  })

  it('the table insert, a saved row and a pasted row carry no mark: nothing arms them', () => {
    // /table writes rows of single spaces, not the tool's text
    const inserted = '| Column 1 | Column 2 |\n| --- | --- |\n|   |   |'
    expect(emptyTrailingRow(inserted, { offset: inserted.lastIndexOf('|   |   |'), text: ROW })).toBeNull()
  })

  it('deleting takes that line and its break and not one other byte; putting it back restores the exact text', () => {
    const tail = `${TABLE}\n${ROW}`
    const { armed } = added()
    const removed = removeRow(tail, armed)!
    expect(removed.value).toBe(TABLE)
    expect(removed.start).toBe(TABLE.length)
    expect(restoreRow(removed.value, armed)!.value).toBe(tail)
    // text after the table stays exactly as it was, blank lines included
    const around = `intro\n\n${TABLE}\n${ROW}\n\nafter  \n`
    const where: ArmedRow = { offset: around.indexOf(ROW), text: ROW }
    expect(removeRow(around, where)!.value).toBe(`intro\n\n${TABLE}\n\nafter  \n`)
    expect(removeRow(TABLE, where)).toBeNull()
  })

  it('follows the person\'s typing above it and is let go when the row changes', () => {
    const { value, armed } = added()
    const above = `intro\n${value}`
    expect(followArmed(armed, value, above)).toEqual({ offset: armed.offset + 6, text: ROW })
    // typing into the header line above it breaks the table: no longer anything to offer
    expect(followArmed(armed, value, `x${value}`)).toBeNull()
    const typed = value.replace(ROW, '| a |  |')
    expect(followArmed(armed, value, typed)).toBeNull()
    expect(followArmed(armed, value, `${value}\n| x | y |`)).toBeNull()
  })

  it('the add-row tool makes one row where it is asked for one', () => {
    // Tab in the last cell of a table whose last row is already empty is the person's second request: one more row, no hidden extra
    const first = tableTab(at(TABLE, TABLE.length - 3), false)!
    const second = tableTab({ value: first.value, start: first.value.length - 3, end: first.value.length - 3 }, false)!
    expect(second.value.split('\n')).toHaveLength(first.value.split('\n').length + 1)
    // a table at the end of the text with a blank line after it keeps its blank line
    const withBlank = `${TABLE}\n\nafter`
    expect(tableEnter(at(withBlank, TABLE.length))!.value).toBe(`${TABLE}\n${ROW}\n\nafter`)
  })
})
