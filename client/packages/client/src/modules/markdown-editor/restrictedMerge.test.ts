import { describe, expect, it } from 'vitest'
import { carryRestricted, reapplyKeepingRestricted } from './restrictedMerge'

const labels = { mine: '<<<<<<< 내 변경', middle: '=======', theirs: '>>>>>>> 최신' }
const ref = (token: string) => `[restricted](penfii:restricted/${token})`
const lines = (...rows: string[]) => rows.join('\n')

describe('reapplyKeepingRestricted: a hidden reference is an ordinary part of the text (M63, X2-11)', () => {
  // The same two references, as tokens of the revision the person started from and as tokens of the latest.
  const base = lines('# 회의록', '첫 문단', `참고: ${ref('OLDtoken01')}`, '| 항목 | 상태 |', '| 점검 | 진행 중 |', `![restricted](penfii:restricted/OLDtoken02)`, '끝')
  const latest = lines('# 회의록', '첫 문단', `참고: ${ref('NEWtoken01')}`, '| 항목 | 상태 |', '| 점검 | 보류 (유나) |', `![restricted](penfii:restricted/NEWtoken02)`, '끝', '유나의 끝 줄')

  it('keeps every line of mine and carries the references as tokens of the latest (the handbook case)', () => {
    const mine = lines('# 회의록', '소라의 새 줄', '첫 문단', `참고: ${ref('OLDtoken01')}`, '| 항목 | 상태 |', '| 점검 | 진행 중 |', `![restricted](penfii:restricted/OLDtoken02)`, '끝')
    const merged = reapplyKeepingRestricted(base, mine, latest, labels)
    expect(merged).toEqual({
      text: lines('# 회의록', '소라의 새 줄', '첫 문단', `참고: ${ref('NEWtoken01')}`, '| 항목 | 상태 |', '| 점검 | 보류 (유나) |', '![restricted](penfii:restricted/NEWtoken02)', '끝', '유나의 끝 줄'),
      conflicts: 0,
      dropped: 0,
    })
  })

  it('keeps the reference on a line I changed when the latest did not change that line', () => {
    const mine = base.replace(`참고: ${ref('OLDtoken01')}`, `참고 (소라): ${ref('OLDtoken01')} 꼭 읽기`)
    const merged = reapplyKeepingRestricted(base, mine, latest, labels)
    expect(merged.text).toContain(`참고 (소라): ${ref('NEWtoken01')} 꼭 읽기`)
    expect(merged.text).not.toContain('OLDtoken')
    expect(merged.dropped).toBe(0)
  })

  it('marks a line both changed, and says the reference my side can no longer carry instead of sending an old token', () => {
    const mine = base.replace(`참고: ${ref('OLDtoken01')}`, `참고 (소라): ${ref('OLDtoken01')}`)
    const theirs = latest.replace(`참고: ${ref('NEWtoken01')}`, `참고 (유나): ${ref('NEWtoken01')}`)
    const merged = reapplyKeepingRestricted(base, mine, theirs, labels)
    expect(merged.conflicts).toBe(1)
    expect(merged.dropped).toBe(1)
    expect(merged.text).toContain('참고 (소라): ')
    expect(merged.text).toContain(`참고 (유나): ${ref('NEWtoken01')}`)
    expect(merged.text).not.toContain('OLDtoken')
  })

  it('does not bring back a reference the latest removed from a line I left alone', () => {
    const mine = base.replace('# 회의록', '# 회의록 (소라)')
    const theirs = latest.replace(`참고: ${ref('NEWtoken01')}\n`, '')
    const merged = reapplyKeepingRestricted(base, mine, theirs, labels)
    expect(merged).toMatchObject({ conflicts: 0, dropped: 0 })
    expect(merged.text).not.toContain('참고:')
    expect(merged.text).toContain('# 회의록 (소라)')
  })

  it('never puts my note next to another reference: with one of several alike gone, none is guessed', () => {
    // Three look-alike lines; the other person removed the first. I wrote a note on the first and removed the last.
    const row = (token: string, note = '') => `- ${note}${ref(token)}`
    const from = lines(row('OLDtoken01'), row('OLDtoken02'), row('OLDtoken03'))
    const mine = lines(row('OLDtoken01', '예산 문서: '), row('OLDtoken02'))
    const theirs = lines(row('NEWtoken_of_2'), row('NEWtoken_of_3'))
    const merged = reapplyKeepingRestricted(from, mine, theirs, labels)
    expect(merged.text).toContain('예산 문서: ')
    expect(merged.text).not.toMatch(/예산 문서: \[restricted\]/)
    expect(merged.dropped).toBeGreaterThan(0)
    expect(merged.conflicts).toBe(1)
    // With as many as before they are the same ones in the same order, and are carried.
    const kept = reapplyKeepingRestricted(from, from.replace('- [', '- 예산 문서: ['), lines(row('NEWtoken_of_1'), row('NEWtoken_of_2'), row('NEWtoken_of_3')), labels)
    expect(kept).toMatchObject({ conflicts: 0, dropped: 0 })
    expect(kept.text.split('\n')[0]).toBe(row('NEWtoken_of_1', '예산 문서: '))
  })

  it('keeps a reference once: a copy of the same one in my text is taken out and counted', () => {
    const mine = base.replace('# 회의록', `# 회의록\n다시: ${ref('OLDtoken01')}`)
    const merged = reapplyKeepingRestricted(base, mine, latest, labels)
    expect(merged.text.split('NEWtoken01')).toHaveLength(2)
    expect(merged.dropped).toBe(1)
    expect(merged.text).toContain('다시: ')
  })

  it('carries my whole text over the latest for an overwrite, with tokens of the latest', () => {
    const mine = base.replace('첫 문단', '내 첫 문단')
    expect(carryRestricted(base, mine, latest)).toEqual({ text: mine.replace('OLDtoken01', 'NEWtoken01').replace('OLDtoken02', 'NEWtoken02'), dropped: 0 })
    expect(carryRestricted(base, mine, latest.replace(`참고: ${ref('NEWtoken01')}`, '참고 없음'))).toMatchObject({ dropped: 1 })
  })

  it('never loses a line of my own text and never sends an old token, over 5,000 seeded random cases', () => {
    let seed = 0xc0ffee
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff
      return seed / 0x80000000
    }
    const pick = (n: number) => Math.floor(random() * n)
    for (let run = 0; run < 5_000; run++) {
      const count = 1 + pick(10)
      // The same references, as old and as new tokens; plain lines repeat often.
      const shape = Array.from({ length: count }, (_, i) => (pick(3) === 0 ? `참고 ${String(i)}: @${String(i)}@` : ['a', 'b', '', '- 항목'][pick(4)]!))
      const as = (rows: string[], kind: string) => rows.map((row) => row.replace(/@(\d+)@/g, (_, n: string) => ref(`${kind}token${n.padStart(4, '0')}`)))
      const edit = (rows: string[], side: string) => {
        const out = [...rows]
        for (let k = pick(4); k > 0; k--) {
          const at = pick(out.length + 1)
          const kind = pick(4)
          if (kind === 0) out.splice(at, 0, `${side}${String(run)}-${String(k)}`)
          else if (kind === 1 && out.length > 0) out.splice(Math.min(at, out.length - 1), 1)
          else if (kind === 2 && out.length > 0) out[Math.min(at, out.length - 1)] += ` ${side}`
          else out.push(`${side}${String(run)}-${String(k)}`)
        }
        return out
      }
      const mineShape = edit(shape, 'm')
      const theirsShape = edit(shape, 't')
      const merged = reapplyKeepingRestricted(as(shape, 'OLD').join('\n'), as(mineShape, 'OLD').join('\n'), as(theirsShape, 'NEW').join('\n'), labels)
      if (merged.text.includes('OLDtoken')) throw new Error(`run ${String(run)} sent an old token`)
      const plain = (line: string) => line.replace(/!?\[restricted\]\(penfii:restricted\/[A-Za-z0-9_-]+\)/g, '').replace(/@\d+@/g, '')
      const out = new Set(merged.text.split('\n').map(plain))
      // Every line I added or changed is in the result, at most without a reference it could not carry.
      const mineAdded = mineShape.filter((line) => line.includes(' m') || line.startsWith('m'))
      for (const line of mineAdded) {
        if (!out.has(plain(line))) throw new Error(`run ${String(run)} lost "${line}": ${JSON.stringify({ shape, mineShape, theirsShape, out: merged.text })}`)
      }
      if (merged.conflicts === 0) {
        const tokens = merged.text.match(/NEWtoken\d+/g) ?? []
        expect(new Set(tokens).size).toBe(tokens.length)
      }
    }
  })
})
