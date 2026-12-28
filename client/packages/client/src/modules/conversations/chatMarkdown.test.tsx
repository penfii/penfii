import { describe, expect, it } from 'vitest'
import { plainFallback } from '../../markdown/plainFallback'
import { copyableMarkdown } from './chatMarkdown'

const ID = '0a1b2c3d-0000-4000-8000-00000000a001'
const TICKET = '0a1b2c3d-0000-4000-8000-00000000b001'
const names = (id: string) => (id === ID ? 'Kim' : undefined)
const refText = (kind: 'TICKET' | 'DOC', id: string) => `https://app.test/${kind.toLowerCase()}/${id}`
const copy = (source: string) => copyableMarkdown(source, names, refText, 'someone')

describe('copyableMarkdown', () => {
  it('writes people by name, Tickets and Docs by address, and drops hidden references', async () => {
    expect(await copy(`hi [@](penfii:user/${ID}) see [#](penfii:ticket/${TICKET}) [restricted](penfii:restricted/AbC123_-xyzAbC123_-xyz) end`))
      .toBe(`hi @Kim see https://app.test/ticket/${TICKET}  end`)
    expect(await copy('[@](penfii:user/0a1b2c3d-0000-4000-8000-00000000a999)')).toBe('@someone')
  })

  it('keeps a file by its name and never by its id', async () => {
    expect(await copy(`![pic.png](penfii:file/${ID}) and [r[1].pdf](penfii:file/${TICKET})`)).toBe('pic.png and r[1].pdf')
  })

  it('does not touch the same characters inside a code span or a fence', async () => {
    const literal = `[@](penfii:user/${ID})`
    expect(await copy(`type \`${literal}\` to mention`)).toBe(`type \`${literal}\` to mention`)
    expect(await copy(`\`\`\`\n${literal}\n\`\`\`\n${literal}`)).toBe(`\`\`\`\n${literal}\n\`\`\`\n@Kim`)
    expect(await copy(`~~~md\n[#](penfii:ticket/${TICKET})\n~~~`)).toBe(`~~~md\n[#](penfii:ticket/${TICKET})\n~~~`)
  })

  it('does not rewrite what is not a reference link: an autolink, an ordinary link, a malformed destination', async () => {
    expect(await copy('<https://example.com> and [site](https://example.com)')).toBe('<https://example.com> and [site](https://example.com)')
    expect(await copy('[@](penfii:user/not-a-uuid)')).toBe('[@](penfii:user/not-a-uuid)')
  })

  it('rewrites several in one text, from the end, without moving the others', async () => {
    expect(await copy(`[@](penfii:user/${ID})[@](penfii:user/${ID}) \`x\` [@](penfii:user/${ID})`)).toBe('@Kim@Kim `x` @Kim')
  })
})

describe('copy leaves no id behind', () => {
  it('rewrites reference-style links and drops their definitions', async () => {
    const out = await copy(`[x][r] and [y][r]\n\n[r]: penfii:ticket/${TICKET}\n`)
    expect(out).not.toContain('penfii:')
    expect(out).not.toContain('[r]')
    expect(out).toBe(`https://app.test/ticket/${TICKET} and https://app.test/ticket/${TICKET}\n\n\n`)
  })
  it('drops an autolink to a penfii address', async () => {
    const out = await copy(`see <penfii:user/${ID}> now`)
    expect(out).not.toContain(ID)
  })
})

describe('plainFallback', () => {
  it('shows no link syntax, id or token before the renderer has loaded', () => {
    const out = plainFallback(`hi [@](penfii:user/${ID}) [r][1] ![pic](penfii:file/${TICKET}) <penfii:doc/${ID}> [x](https://e.com)\n\n[1]: penfii:ticket/${TICKET}`)
    expect(out).not.toMatch(/penfii:|\]\(|\]\[/)
    expect(out).toContain('hi @')
    expect(out).toContain('pic')
  })

  it('keeps a web address of an autolink readable', () => {
    expect(plainFallback('see <https://a.test/x_y?k=1>를 <mailto:a@b.c>')).toBe('see https://a.test/x_y?k=1를 ')
  })
})
