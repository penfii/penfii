import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isSkipped, mapOffset, namedLabel, toNamed, toNeutral, type NameOf } from './names'

const U = '11111111-1111-4111-8111-111111111111'
const T = '22222222-2222-4222-8222-222222222222'
const D = '33333333-3333-4333-8333-333333333333'
const HIDDEN = '66666666-6666-4666-8666-666666666666'
const names: Record<string, string> = { [U]: '박민호', [T]: 'MOB-002 로그인 오류', [D]: '팀 [핸드북] \\ `v2`' }
const nameOf: NameOf = (_kind, id) => names[id.toLowerCase()]

describe('names in the writing box (M38)', () => {
  it('names a person, a Ticket and a Doc with what this reader can see, and takes the names off again', () => {
    const stored = `안녕 [@](penfii:user/${U}), [#](penfii:ticket/${T}) 와 [doc](penfii:doc/${D}) 참고`
    const shown = toNamed(stored, nameOf).text
    expect(shown).toBe(`안녕 [@박민호](penfii:user/${U}), [#MOB-002 로그인 오류](penfii:ticket/${T}) 와 [팀 \\[핸드북\\] \\\\ 'v2'](penfii:doc/${D}) 참고`)
    expect(toNeutral(shown).text).toBe(stored)
  })

  it('leaves the neutral label of what this reader may not see, and of what is not known yet', () => {
    const stored = `[@](penfii:user/${HIDDEN}) [#](penfii:ticket/${HIDDEN})`
    expect(toNamed(stored, nameOf).text).toBe(stored)
  })

  it('touches nothing in code, in an indented line or in HTML, in either direction', () => {
    const inCode = [
      `\`[@](penfii:user/${U})\``,
      `\`\`\`\n[@](penfii:user/${U})\n[Kim](penfii:user/${U})\n\`\`\``,
      `    [Kim](penfii:user/${U})`,
      `<div>\n[Kim](penfii:user/${U})\n</div>`,
      `\`\` a \` [Kim](penfii:user/${U}) \`\``,
    ]
    for (const text of inCode) {
      expect(toNamed(text, nameOf).text).toBe(text)
      expect(toNeutral(text).text).toBe(text)
    }
  })

  it('a list item does not lend a backtick to the next one: the link in a code span there stays as it is', () => {
    const text = `- a \`x\n- \`[Kim](penfii:user/${U})\``
    expect(toNeutral(text).text).toBe(text)
  })

  it('is not fooled by an escaped bracket or an image', () => {
    const text = `\\[Kim](penfii:user/${U}) ![Kim](penfii:user/${U})`
    expect(toNeutral(text).text).toBe(text)
  })

  it('neutralises any label the writer typed on a reference, as the server would', () => {
    expect(toNeutral(`[Fix the login bug](penfii:ticket/${T}) [](penfii:user/${U})`).text).toBe(`[#](penfii:ticket/${T}) [@](penfii:user/${U})`)
  })

  it('maps offsets between the two texts; an offset inside a changed label goes to its end', () => {
    const stored = `a [@](penfii:user/${U}) b`
    const { text, edits } = toNamed(stored, nameOf)
    expect(text.slice(mapOffset(edits, stored.length - 1))).toBe('b')
    expect(mapOffset(edits, 0)).toBe(0)
    expect(mapOffset(edits, 4)).toBe(3 + namedLabel('USER', '박민호').length)
    const back = toNeutral(text)
    expect(mapOffset(back.edits, text.length - 1)).toBe(stored.length - 1)
  })

  it('says where a pick must stay neutral', () => {
    expect(isSkipped('`a b`', 2)).toBe(true)
    expect(isSkipped('a b', 2)).toBe(false)
  })
})

type Case = { id: string; markdown: string }
const fixtures = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../../contracts/markdown-fixtures/derive.json'), 'utf8')) as { cases: Case[] }
const everyone: NameOf = (kind) => (kind === 'USER' ? 'Kim `x` [a]' : kind === 'TICKET' ? 'PEN-1 Fix' : 'Guide \\ notes')

describe('exact round trip over the shared fixtures (CONTRACT 5.6)', () => {
  for (const fixture of fixtures.cases) {
    it(fixture.id, () => {
      const stored = toNeutral(fixture.markdown).text
      // What leaves the Editor after naming is what the server would have stored; an already stored text is unchanged.
      expect(toNeutral(toNamed(stored, everyone).text).text).toBe(stored)
      expect(toNeutral(stored).text).toBe(stored)
    })
  }
})

describe('no name leaves the Editor, whatever surrounds the links (review R1)', () => {
  const ID = '0d7f51e1-ef3c-48c0-9b36-8be54a54a2e9'
  const PIECES = [
    `[@](penfii:user/${ID})`, `[#](penfii:ticket/${ID})`, `[doc](penfii:doc/${ID})`,
    '`', '``', '```', '~~~', '\n', '\n\n', '    ', '\t', '- ', '1. ', '> ', '<div>', '<!--', '-->', '\\', '!', '[', ']', '|', '*', ' ', 'a', '줄',
  ]
  const NAMES = ['김`철수', '``', '`', '제목 # 1', 'a [b] c', 'back\\slash', '줄\n바꿈', '**굵게**', '<b>', '[@]', 'x\\`y']
  /** A small seeded generator (mulberry32), so a failure can be run again. */
  function random(seed: number) {
    let state = seed
    return () => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  it('toNeutral(toNamed(x)) === x for 20,000 seeded texts of tricky pieces and names', () => {
    const next = random(20261211)
    const pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)]!
    for (let run = 0; run < 20_000; run += 1) {
      const text = Array.from({ length: 2 + Math.floor(next() * 12) }, () => pick(PIECES)).join('')
      const stored = toNeutral(text).text
      const nameOf: NameOf = () => pick(NAMES)
      const shown = toNamed(stored, nameOf).text
      const back = toNeutral(shown).text
      if (back !== stored) throw new Error(`round trip broken for ${JSON.stringify(stored)} shown as ${JSON.stringify(shown)}`)
    }
  })

  it('the lead\'s example: a name with a backtick after an unpaired backtick', () => {
    const stored = `\`\t[#](penfii:ticket/${ID})[#](penfii:ticket/${ID})[\`\`\n> a-->`
    const shown = toNamed(stored, () => '김`철수').text
    expect(shown).not.toContain('`철수')
    expect(toNeutral(shown).text).toBe(stored)
  })

  it('a name is shown without backticks (an apostrophe in their place), also for a pick', () => {
    expect(namedLabel('USER', '김`철수')).toBe("@김'철수")
  })
})
