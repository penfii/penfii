import { describe, expect, it } from 'vitest'
import { hasMarkers, lineChanges, mergeText } from './mergeText'

const labels = { mine: '<<<<<<< 내 변경', middle: '=======', theirs: '>>>>>>> 최신' }
const lines = (...rows: string[]) => rows.join('\n')

describe('mergeText: my changes on top of the latest (M51)', () => {
  it('keeps both sides when they changed different lines', () => {
    const base = lines('제목', '첫 문단', '둘째 문단', '셋째 문단')
    const mine = lines('제목', '첫 문단 (내 수정)', '둘째 문단', '셋째 문단')
    const theirs = lines('제목', '첫 문단', '둘째 문단', '셋째 문단', '넷째 문단 (민호)')
    expect(mergeText(base, mine, theirs, labels)).toEqual({ text: lines('제목', '첫 문단 (내 수정)', '둘째 문단', '셋째 문단', '넷째 문단 (민호)'), conflicts: 0 })
  })

  it('keeps both added paragraphs when both wrote at the end (the qa1 case), marking them for the person', () => {
    const base = '기준 문단 BASE\n'
    const mine = '기준 문단 BASE\n\n건우 문단\n'
    const theirs = '기준 문단 BASE\n\n민호 문단\n'
    const merged = mergeText(base, mine, theirs, labels)
    expect(merged.conflicts).toBe(1)
    expect(merged.text).toContain('건우 문단')
    expect(merged.text).toContain('민호 문단')
    expect(merged.text.split('\n')).toEqual(['기준 문단 BASE', '', labels.mine, '건우 문단', labels.middle, '민호 문단', labels.theirs, ''])
    expect(hasMarkers(merged.text, labels)).toBe(true)
  })

  it('takes one side when the other did not touch the lines, and a change both made the same way once', () => {
    expect(mergeText('a\nb', 'a\nb', 'a\nB', labels)).toEqual({ text: 'a\nB', conflicts: 0 })
    expect(mergeText('a\nb', 'a\nB', 'a\nb', labels)).toEqual({ text: 'a\nB', conflicts: 0 })
    expect(mergeText('a\nb', 'a\nB', 'a\nB', labels)).toEqual({ text: 'a\nB', conflicts: 0 })
  })

  it('never drops a line: a removal on one side and an edit of the same line on the other is shown, not decided', () => {
    const merged = mergeText('a\nb\nc', 'a\nc', 'a\nb changed\nc', labels)
    expect(merged.conflicts).toBe(1)
    expect(merged.text).toBe(lines('a', labels.mine, labels.middle, 'b changed', labels.theirs, 'c'))
  })

  it('with no known base (an old draft) shows the whole text of both sides once, unless they are equal', () => {
    expect(mergeText('', 'same', 'same', labels)).toEqual({ text: 'same', conflicts: 0 })
    const merged = mergeText('', 'mine', 'theirs', labels)
    expect(merged.text).toBe(lines(labels.mine, 'mine', labels.middle, 'theirs', labels.theirs))
  })

  it('stays exact on a long page beyond the size where lines are matched one by one', () => {
    const base = Array.from({ length: 4000 }, (_, i) => `줄 ${String(i)}`)
    const mine = [...base]; mine[10] = '내 수정'
    const theirs = [...base]; theirs[3990] = '민호 수정'
    const merged = mergeText(base.join('\n'), mine.join('\n'), theirs.join('\n'), labels)
    expect(merged.conflicts).toBe(0)
    const out = merged.text.split('\n')
    expect(out).toHaveLength(4000)
    expect(out[10]).toBe('내 수정')
    expect(out[3990]).toBe('민호 수정')
  })

  it('shows changes to neighbouring lines as one overlap (as diff3 does): nothing between them proves they are apart', () => {
    const merged = mergeText('a\nb\nc', 'a\nB mine\nc', 'A theirs\nb\nc', labels)
    expect(merged).toEqual({ text: lines(labels.mine, 'a', 'B mine', labels.middle, 'A theirs', 'b', labels.theirs, 'c'), conflicts: 1 })
  })

  it('marks the lines of one text that the other does not have', () => {
    expect(lineChanges('a\nb\nc', 'a\nc\nd')).toEqual([false, true, false])
  })

  it('keeps two small changes small in a long Doc, far apart or close, at 5,000 and 20,000 lines (X2-12)', () => {
    for (const size of [5_000, 20_000]) {
      const base = Array.from({ length: size }, (_, i) => (i % 7 === 0 ? '' : `## 줄 ${String(i)}`))
      for (const [mineAt, theirsAt] of [[3, Math.floor(size / 2)], [Math.floor(size / 2), Math.floor(size / 2) + 3]] as const) {
        const mine = [...base]
        mine.splice(mineAt, 1, '내 수정', '내가 넣은 줄')
        const theirs = [...base]
        theirs[theirsAt] = '민호 수정'
        theirs.push('민호의 끝 줄')
        const merged = mergeText(base.join('\n'), mine.join('\n'), theirs.join('\n'), labels)
        expect(merged.conflicts).toBe(0)
        expect(merged.tooDifferent).toBeUndefined()
        const out = merged.text.split('\n')
        expect(out).toHaveLength(size + 2)
        expect(out[mineAt]).toBe('내 수정')
        expect(out).toContain('민호 수정')
        expect(out.at(-1)).toBe('민호의 끝 줄')
      }
    }
  })

  it('says when two texts are too different to be matched line by line, and still loses no line', () => {
    const base = Array.from({ length: 3_000 }, (_, i) => `기준 ${String(i)}`)
    const mine = base.map((line) => `${line} 나`)
    const theirs = base.map((line) => `${line} 민호`)
    const merged = mergeText(base.join('\n'), mine.join('\n'), theirs.join('\n'), labels)
    expect(merged.tooDifferent).toBe(true)
    const out = new Set(merged.text.split('\n'))
    expect([...mine, ...theirs].every((line) => out.has(line))).toBe(true)
  })

  it('loses no line either side added, over 20,000 seeded random cases', () => {
    // A small, fixed generator: the same cases on every run and every machine.
    let seed = 0x5eed
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff
      return seed / 0x80000000
    }
    const pick = (n: number) => Math.floor(random() * n)
    let added = 0
    const edit = (lines: string[], side: string) => {
      const out = [...lines]
      for (let k = pick(5); k > 0; k--) {
        const at = pick(out.length + 1)
        const kind = pick(3)
        const line = `${side}${String(added++)}`
        if (kind === 0) out.splice(at, 0, line)
        else if (kind === 1 && out.length > 0) out.splice(Math.min(at, out.length - 1), 1)
        else if (out.length > 0) out.splice(Math.min(at, out.length - 1), 1, line)
        else out.push(line)
      }
      return { lines: out, added: out.filter((line) => line.startsWith(side)) }
    }
    for (let run = 0; run < 20_000; run++) {
      // Few distinct lines, so the same line often stands in several places.
      const base = Array.from({ length: pick(12) }, () => ['a', 'b', 'c', '', '- 항목'][pick(5)]!)
      const mine = edit(base, 'm')
      const theirs = edit(base, 't')
      const merged = mergeText(base.join('\n'), mine.lines.join('\n'), theirs.lines.join('\n'), labels)
      const out = merged.text.split('\n')
      for (const line of [...mine.added, ...theirs.added]) {
        if (!out.includes(line)) throw new Error(`run ${String(run)} lost ${line}: ${JSON.stringify({ base, mine: mine.lines, theirs: theirs.lines, out })}`)
      }
      if (mine.lines.join('\n') === base.join('\n')) expect(merged).toEqual({ text: theirs.lines.join('\n'), conflicts: 0 })
    }
  })
})

// PFI-109: a table row left intentionally empty at the end of a table is text like any other, and the merge keeps it as written.
describe('mergeText with a table whose last row is intentionally empty (PFI-109)', () => {
  const table = (...rows: string[]) => lines('| Area | State |', '| --- | --- |', ...rows)
  const EMPTY = '|  |  |'

  it('keeps the empty last row byte for byte when a change elsewhere is merged', () => {
    const base = lines('# Plan', '', table('| Docs | Checked |', EMPTY), '', 'closing words')
    const mine = lines('# Plan (mine)', '', table('| Docs | Checked |', EMPTY), '', 'closing words')
    const theirs = lines('# Plan', '', table('| Docs | Checked |', EMPTY), '', 'closing words', '', 'a new paragraph from them')
    const merged = mergeText(base, mine, theirs, labels)
    expect(merged.conflicts).toBe(0)
    expect(merged.text).toBe(lines('# Plan (mine)', '', table('| Docs | Checked |', EMPTY), '', 'closing words', '', 'a new paragraph from them'))
    expect(merged.text.split('\n')).toContain(EMPTY)
  })

  it('keeps the empty row when only the other side edited a row above it', () => {
    const base = table('| Docs | Checked |', '| Api | Open |', EMPTY)
    const mine = base
    const theirs = table('| Docs | Checked |', '| Api | Done |', EMPTY)
    const merged = mergeText(base, mine, theirs, labels)
    expect(merged).toEqual({ text: theirs, conflicts: 0 })
  })

  it('reports a conflict on that row instead of dropping it: deleting it on one side and filling it on the other keeps both', () => {
    const base = table('| Docs | Checked |', EMPTY)
    const mine = table('| Docs | Checked |') // I deleted the empty row
    const theirs = table('| Docs | Checked |', '| Api | Open |') // they filled it
    const merged = mergeText(base, mine, theirs, labels)
    expect(merged.conflicts).toBe(1)
    expect(merged.text).toContain('| Api | Open |')
    expect(hasMarkers(merged.text, labels)).toBe(true)
  })

  it('reports a conflict when both sides wrote different things into that row, and loses neither', () => {
    const base = table('| Docs | Checked |', EMPTY)
    const mine = table('| Docs | Checked |', '| Mine | A |')
    const theirs = table('| Docs | Checked |', '| Theirs | B |')
    const merged = mergeText(base, mine, theirs, labels)
    expect(merged.conflicts).toBe(1)
    expect(merged.text).toContain('| Mine | A |')
    expect(merged.text).toContain('| Theirs | B |')
  })
})
