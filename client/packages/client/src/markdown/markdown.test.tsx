import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { MarkdownView, markdownExcerpt, markdownHeadings, parseRefs, type MarkdownViewProps } from './index'
import { I18nProvider } from '../i18n/I18nProvider'
import { isInternalImage, safeUrl } from './plugins'
import { parsePenfiiUrl } from './reference'
import { imageSvg } from './MermaidBlock'
import { RichTextEnvContext, type RichTextEnv } from './env'
import { refResolverFromEnv } from './envResolver'

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), parse: vi.fn(() => Promise.resolve(true)), render: vi.fn(() => Promise.resolve({ svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' })) } }))
beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

type Derived = { mentions: Array<{ userId: string }>; refs: Array<{ kind: string; id: string }>; files: string[]; excerpt: string }
type Case = { id: string; markdown: string; derived: Derived; excerptMax?: number }
const fixtures = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../contracts/markdown-fixtures/derive.json'), 'utf8')) as { defaults: { excerptMax: number }; cases: Case[] }

function view(source: string, props: Partial<MarkdownViewProps> = {}) {
  return render(<I18nProvider><MarkdownView source={source} context="document" {...props} /></I18nProvider>)
}
const key = (ref: { kind: string; id: string }) => `${ref.kind}/${ref.id}`
const expectedKeys = (derived: Derived) => [...new Set([...derived.mentions.map((m) => `user/${m.userId}`), ...derived.refs.map(key), ...derived.files.map((id) => `file/${id}`)])].sort()

describe('shared fixtures (contracts/markdown-fixtures/derive.json)', () => {
  it('has the cases', () => { expect(fixtures.cases.length).toBeGreaterThanOrEqual(40) })
  for (const item of fixtures.cases) {
    it(`${item.id}: refs, rendered anchors and excerpt agree with the server's derivation`, () => {
      const expected = expectedKeys(item.derived)
      expect(parseRefs(item.markdown).map(key).sort()).toEqual(expected)
      for (const context of ['document', 'conversation'] as const) {
        const { container, unmount } = view(item.markdown, { context })
        const found = [...new Set([...container.querySelectorAll('[data-ref-kind]')].map((node) => `${node.getAttribute('data-ref-kind')}/${node.getAttribute('data-ref-id')}`))].sort()
        expect(found, `rendered anchors, ${context}`).toEqual(expected)
        unmount()
      }
      expect(markdownExcerpt(item.markdown, item.excerptMax ?? fixtures.defaults.excerptMax)).toBe(item.derived.excerpt)
    })
  }
})

const U = '11111111-1111-4111-8111-111111111111'
const T = '22222222-2222-4222-8222-222222222222'
const D = '33333333-3333-4333-8333-333333333333'

describe('markdownExcerpt with labels (L23)', () => {
  it('names what the host may name and keeps the neutral mark otherwise', () => {
    const body = `ask [@](penfii:user/${U}) about [#](penfii:ticket/${T}) and [#](penfii:doc/${D})`
    expect(markdownExcerpt(body, 200)).toBe('ask @ about # and #')
    const label = (ref: { kind: string; id: string }) => (ref.id === U ? 'Mina' : ref.id === T ? 'PFI-12' : undefined)
    expect(markdownExcerpt(body, 200, label)).toBe('ask @Mina about PFI-12 and #')
  })
})
const F = '44444444-4444-4444-8444-444444444444'

describe('references are drawn from what the app knows now', () => {
  const body = `[@](penfii:user/${U}) [#](penfii:ticket/${T}) [doc](penfii:doc/${D}) [Fix the login bug](penfii:ticket/${T})`
  it('shows the current name and title, never the stored label, and never an id', () => {
    const { container } = view(body, {
      resolveRef: (ref) => ref.kind === 'user' ? { state: 'ok', label: 'Mina' } : { state: 'ok', label: ref.kind === 'doc' ? 'Spec' : 'Login bug', href: `/open/${ref.kind}` },
    })
    expect(container.querySelector('.mention')?.textContent).toBe('@Mina')
    expect([...container.querySelectorAll('a[data-ref-kind]')].map((a) => a.textContent)).toEqual(['◆ Login bug', '▤ Spec', '◆ Login bug'])
    expect(container.textContent).not.toContain('Fix the login bug')
    expect(container.textContent).not.toContain(T)
    expect(container.querySelector('a[data-ref-kind=doc]')?.getAttribute('href')).toBe('/open/doc')
  })
  it('says "Document in the trash" for a page in the trash that the reader may open, without naming it, and still opens it', () => {
    const { container } = view(`[doc](penfii:doc/${D}) [#](penfii:ticket/${T})`, {
      resolveRef: (ref) => ref.kind === 'doc' ? { state: 'ok', label: 'Secret plan', href: '/open/doc', trashed: true } : { state: 'ok', label: 'Login bug', href: '/open/ticket' },
    })
    const chip = container.querySelector('a[data-ref-kind=doc]')
    expect(chip?.textContent).toBe('▤ Document in the trash')
    expect(chip?.classList.contains('is-trashed')).toBe(true)
    expect(chip?.getAttribute('href')).toBe('/open/doc')
    expect(container.textContent).not.toContain('Secret plan')
    expect(container.querySelector('a[data-ref-kind=ticket]')?.classList.contains('is-trashed')).toBe(false)
  })
  it('carries "in the trash" from the shell\'s answer to the chip, only for a page the reader may open there', () => {
    const answers = { [D]: { kind: 'DOC' as const, id: D, available: true, title: 'Spec', trashed: true }, [T]: { kind: 'TICKET' as const, id: T, available: true, title: 'Bug', projectId: 'p' } }
    const env: RichTextEnv = { workspaceId: 'w1', resolver: { subscribe: () => () => undefined, getVersion: () => 0, want: (_kind, id) => answers[id as keyof typeof answers] }, space: undefined, navigate: vi.fn() }
    const resolve = refResolverFromEnv(env)
    expect(resolve({ kind: 'doc', id: D })).toMatchObject({ state: 'ok', label: 'Spec', trashed: true })
    expect(resolve({ kind: 'ticket', id: T })).not.toHaveProperty('trashed')
  })
  it('shows a neutral chip for restricted, missing and loading, with no title, key or address', () => {
    for (const [state, text] of [['restricted', 'Restricted'], ['missing', "Item you can't open"]] as const) {
      const { container, unmount } = view(body, { resolveRef: () => ({ state }) })
      const chips = [...container.querySelectorAll('[data-ref-kind]')]
      expect(chips.length).toBe(4)
      expect(chips.every((chip) => chip.textContent === text && chip.tagName === 'SPAN' && !chip.getAttribute('href'))).toBe(true)
      unmount()
    }
    const { container } = view(body, { resolveRef: () => ({ state: 'loading' }) })
    expect(container.querySelectorAll('.is-loading').length).toBe(4)
  })
  it('draws a restricted token as the neutral chip and never links it', () => {
    const { container } = view('[restricted](penfii:restricted/AbC123_-xyz987)')
    const chip = container.querySelector('[data-ref-kind=restricted]')
    expect(chip?.textContent).toBe('Restricted')
    expect(container.querySelector('a')).toBeNull()
  })
  it('hands a click on a resolved chip to the host', () => {
    const onOpenRef = vi.fn()
    const { container } = view(`[#](penfii:ticket/${T})`, { resolveRef: () => ({ state: 'ok', label: 'X', href: '/t' }), onOpenRef })
    fireEvent.click(container.querySelector('a')!)
    expect(onOpenRef).toHaveBeenCalledWith({ kind: 'ticket', id: T })
  })
  it('reports the distinct references and the headings once per source', async () => {
    const onRefsFound = vi.fn()
    const onHeadings = vi.fn()
    const { rerender } = view(`# A\n\n[@](penfii:user/${U}) [@](penfii:user/${U}) ![x](penfii:file/${F})\n\n## A`, { onRefsFound, onHeadings })
    await waitFor(() => expect(onRefsFound).toHaveBeenCalledTimes(1))
    expect(onRefsFound).toHaveBeenCalledWith([{ kind: 'user', id: U }, { kind: 'file', id: F }])
    expect(onHeadings).toHaveBeenCalledWith([{ level: 1, text: 'A', id: 'md-a' }, { level: 2, text: 'A', id: 'md-a-1' }])
    rerender(<I18nProvider><MarkdownView source="same" context="document" onRefsFound={onRefsFound} onHeadings={onHeadings} /></I18nProvider>)
    await waitFor(() => expect(onRefsFound).toHaveBeenCalledTimes(2))
  })
  it('draws files from the host\'s resolution: image, video, link, and neutral for a hidden one', () => {
    const resolveFile = (id: string) => id === F
      ? { state: 'ok' as const, kind: 'video' as const, name: 'clip.mp4', url: '/v/clip' }
      : { state: 'restricted' as const }
    const { container } = view(`![clip](penfii:file/${F}) [s](penfii:file/55555555-5555-4555-8555-555555555555)`, { resolveFile })
    expect(container.querySelector('video')?.getAttribute('src')).toBe('/v/clip')
    expect(container.querySelector('[data-ref-state=restricted]')?.textContent).toBe('Restricted')
  })
  it('without a host a file image is the file\'s content address', () => {
    const { container } = view(`![shot](penfii:file/${F})`)
    expect(container.querySelector('img')?.getAttribute('src')).toBe(`/v1/files/${F}/content`)
  })
})

describe('reading is safe', () => {
  it('renders GFM: table in a scroll box, read-only task list, strike, autolink, gemoji', async () => {
    const { container } = view('| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n- [ ] open\n\n~~old~~ https://example.com :tada: :nosuchcode:')
    expect(container.querySelector('.md-scroll table')).not.toBeNull()
    const boxes = container.querySelectorAll<HTMLInputElement>('input[type=checkbox]')
    expect([...boxes].map((box) => [box.checked, box.disabled])).toEqual([[true, true], [false, true]])
    expect(container.querySelector('del')?.textContent).toBe('old')
    expect(container.querySelector('a[href="https://example.com"]')).not.toBeNull()
    await waitFor(() => expect(container.textContent).toContain('🎉'))
    expect(container.textContent).toContain(':nosuchcode:')
  })
  it('keeps a single line break soft in a document and visible in a conversation', () => {
    expect(view('one\ntwo').container.querySelector('br')).toBeNull()
    cleanup()
    expect(view('one\ntwo', { context: 'conversation' }).container.querySelector('br')).not.toBeNull()
  })
  it('never runs or drops raw HTML and refuses script URLs', () => {
    const { container } = view('<img src=x onerror=alert(1)> <script>alert(1)</script>\n\n[x](javascript:alert(1)) [y](data:text/html,hi) [z](  JaVaScRiPt:1) ![i](https://evil.test/p.png) [w](//evil.test) [v](vbscript:1) [u](file:///etc/passwd)')
    expect(container.querySelector('script, img[onerror]')).toBeNull()
    expect(container.textContent).toContain('<script>alert(1)</script>')
    expect(container.querySelector('a[href^="javascript" i], a[href^="data"], a[href^="vbscript"], a[href^="file"], a[href^="//"]')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('a[href="https://evil.test/p.png"]')).not.toBeNull()
  })
  it('shows a malformed or autolinked penfii: link as text and an image of a person as its alt text', () => {
    const { container } = view(`[@x](penfii:user/not-a-uuid) <penfii:user/${U}> ![pic](penfii:user/${U}) [n](penfii:team/${U})`)
    expect(container.querySelector('a, [data-ref-kind], img')).toBeNull()
    expect(container.textContent).toContain('@x')
    expect(container.textContent).toContain(`penfii:user/${U}`)
    expect(container.textContent).toContain('pic')
  })
  it('does not interpret anything inside code, and gives headings stable ids the outline shares', () => {
    const source = '# 한글 제목\n\n# 한글 제목\n\n`:tada: https://x.test [@](penfii:user/' + U + ')`\n\n```js\nconst a = ":tada:"\n```'
    const { container } = view(source)
    expect([...container.querySelectorAll('h1')].map((h) => h.id)).toEqual(['md-한글-제목', 'md-한글-제목-1'])
    expect(markdownHeadings(source).map((h) => h.id)).toEqual(['md-한글-제목', 'md-한글-제목-1'])
    expect(container.querySelector('code a, [data-ref-kind]')).toBeNull()
    expect(container.textContent).toContain(':tada: https://x.test')
    expect(container.textContent).toContain('const a = ":tada:"')
  })
  it('reads bold, italic and strikethrough next to Korean, Japanese and Chinese as people expect (M54)', () => {
    for (const context of ['document', 'conversation'] as const) {
      const { container } = view('**중요(필수)**입니다 **"인용"**은 *강조*를 ~~취소(선)~~된 **「引用」**を **重要（必須）**です **中文（括号）**是', { context })
      expect([...container.querySelectorAll('strong')].map((el) => el.textContent)).toEqual(['중요(필수)', '"인용"', '「引用」', '重要（必須）', '中文（括号）'])
      expect(container.querySelector('em')?.textContent).toBe('강조')
      expect(container.querySelector('del')?.textContent).toBe('취소(선)')
      expect(container.textContent).not.toContain('*')
      cleanup()
    }
  })
  it('reads ASCII text exactly as CommonMark does, even where the Korean rule would differ (M54)', () => {
    const { container } = view('a**b(c)**d and **foo**bar and *(*foo*)* and foo*bar* and **foo "*bar*" foo** and _a(b)_c')
    expect(container.querySelector('p')!.innerHTML).toBe('a**b(c)**d and <strong>foo</strong>bar and <em>(<em>foo</em>)</em> and foo<em>bar</em> and <strong>foo "<em>bar</em>" foo</strong> and _a(b)_c')
  })
  it('gives a heading with Korean bold the same id in the outline as on the page, and finds a mention inside such bold (M54)', () => {
    const source = '## **중요(필수)**입니다\n\n**[@](penfii:user/0a1b2c3d-0000-4000-8000-000000000001)님**에게'
    const { container } = view(source)
    expect(container.querySelector('h2')!.id).toBe(markdownHeadings(source)[0]!.id)
    expect(markdownHeadings(source)[0]!.text).toBe('중요(필수)입니다')
    expect(parseRefs(source)).toHaveLength(1)
    expect(container.querySelector('strong [data-ref-kind], strong .mention')).not.toBeNull()
  })
  it('lazy-renders mermaid as an image and falls back to code over the limits', async () => {
    const { container } = view('```mermaid\ngraph TD; A-->B\n```')
    await waitFor(() => expect(container.querySelector('.md-diagram img')?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/))
    cleanup()
    const big = view('```mermaid\n' + 'A-->B\n'.repeat(5000) + '```')
    await waitFor(() => expect(big.container.querySelector('.code-block')).not.toBeNull())
    cleanup()
    const lines = view('```mermaid\n' + 'A-->B\n'.repeat(401) + '```')
    await waitFor(() => expect(lines.container.querySelector('.code-block')).not.toBeNull())
  })
  it('gives a diagram its own size, so a small one is not blown up to the width of the page (CC-16a)', () => {
    const out = imageSvg('<svg xmlns="http://www.w3.org/2000/svg" width="100%" style="max-width: 320px; background: white;" viewBox="0 0 320 180"><g/></svg>')!
    const svg = new DOMParser().parseFromString(out, 'image/svg+xml').documentElement
    expect(svg.getAttribute('width')).toBe('320')
    expect(svg.getAttribute('height')).toBe('180')
    expect(svg.getAttribute('style')).not.toContain('max-width')
    expect(svg.getAttribute('style')).toContain('background')
    // A picture that already has its size keeps it.
    const sized = imageSvg('<svg xmlns="http://www.w3.org/2000/svg" width="50" height="40" viewBox="0 0 100 80"></svg>')!
    expect(sized).toContain('width="50"')
  })
  it('says why a diagram cannot be drawn, above its source (CC-16b)', async () => {
    const mermaid = (await import('mermaid')).default as unknown as { parse: ReturnType<typeof vi.fn> }
    mermaid.parse.mockRejectedValueOnce(new Error("Parse error on line 1:\nA[깨진 도표 --> B{{\n-----^\nExpecting 'SQE', 'PE', got 'DIAMOND_START'"))
    const { container } = view('```mermaid\nA[깨진 도표 --> B{{\n```')
    await waitFor(() => expect(container.querySelector('.md-diagram-error')).not.toBeNull())
    expect(container.querySelector('.md-diagram-error')!.textContent).toBe("This diagram cannot be drawn: Parse error on line 1 · Expecting 'SQE', 'PE', got 'DIAMOND_START'")
    expect(container.querySelector('.md-diagram-error + .code-block, .md-diagram-error ~ * .code-block, .md-diagram-error ~ .code-block')).not.toBeNull()
  })
  it('draws a diagram with a click link as a well-formed picture without the link', async () => {
    const mermaid = (await import('mermaid')).default as unknown as { render: ReturnType<typeof vi.fn> }
    // What Mermaid returns for `click A href "…"`: an xlink attribute whose namespace is never declared, and HTML <br>.
    mermaid.render.mockResolvedValueOnce({ svg: '<svg id="mmd-1" xmlns="http://www.w3.org/2000/svg"><g><a xlink:href="https://evil.test/click" target="_blank"><g class="node"><text>start<br>here&nbsp;now</text></g></a><g class="node"><text>NODE_B</text></g></g></svg>' })
    const { container } = view('```mermaid\ngraph LR\n  A --> B\n  click A href "https://evil.test/click"\n```')
    await waitFor(() => expect(container.querySelector('.md-diagram img')).not.toBeNull())
    const src = container.querySelector('.md-diagram img')!.getAttribute('src')!
    const svg = decodeURIComponent(src.slice(src.indexOf(',') + 1))
    expect(new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('parsererror')).toBeNull()
    expect(svg).not.toContain('evil.test')
    expect(svg).not.toMatch(/<a[\s>]/)
    // Nothing after the <br> is lost: the rest of the label and the next node are both in the picture.
    const drawn = new DOMParser().parseFromString(svg, 'image/svg+xml')
    expect([...drawn.getElementsByTagName('text')].map((text) => text.textContent)).toEqual(['starthere\u00a0now', 'NODE_B'])
    expect(drawn.querySelectorAll('g.node')).toHaveLength(2)
  })
  it('shows the source, not a cut-short picture, when the drawn SVG cannot be read as XML', async () => {
    const mermaid = (await import('mermaid')).default as unknown as { render: ReturnType<typeof vi.fn> }
    mermaid.render.mockResolvedValueOnce({ svg: '<svg id="mmd-1" xmlns="http://www.w3.org/2000/svg"><g><text>open<p>paragraph</text></g></svg>' })
    const { container } = view('```mermaid\ngraph LR\n  A --> B\n```')
    await waitFor(() => expect(container.querySelector('.code-block')).not.toBeNull())
    expect(container.querySelector('.md-diagram img')).toBeNull()
    expect(container.textContent).toContain('A --> B')
  })
  it('falls back to the source when the diagram cannot be drawn', async () => {
    const mermaid = (await import('mermaid')).default as unknown as { parse: ReturnType<typeof vi.fn> }
    mermaid.parse.mockRejectedValueOnce(new Error('Parse error'))
    const { container } = view('```mermaid\nnot a diagram\n```')
    await waitFor(() => expect(container.querySelector('.code-block')?.textContent).toContain('not a diagram'))
    await act(async () => undefined)
  })
  it('safeUrl and parsePenfiiUrl', () => {
    expect([safeUrl('/w/1/docs'), safeUrl('https://a.test/x'), safeUrl('mailto:a@b.c'), safeUrl('javascript:1'), safeUrl(' JaVaScRiPt:1'), safeUrl('//evil.test'), safeUrl('/\\evil.test'), safeUrl('https://u:p@a.test'), safeUrl('penfii:user/x'), safeUrl(`penfii:user/${U}`)])
      .toEqual(['/w/1/docs', 'https://a.test/x', 'mailto:a@b.c', '', '', '', '', '', '', `penfii:user/${U}`])
    expect(parsePenfiiUrl(`penfii:user/${U.toUpperCase()}`)).toEqual({ kind: 'user', id: U })
    expect(parsePenfiiUrl(`penfii:user/${U}/x`)).toBeNull()
    expect(parsePenfiiUrl(`penfii:user/${U}?a=1`)).toBeNull()
    expect(parsePenfiiUrl('penfii:restricted/short')).toBeNull()
  })
})

describe('the penfii: grammar is the server\'s', () => {
  const U = '11111111-1111-4111-8111-111111111111'
  it('is case-sensitive and never trims', () => {
    expect(parsePenfiiUrl(`penfii:user/${U}`)).toEqual({ kind: 'user', id: U })
    for (const bad of [`PENFII:user/${U}`, `Penfii:user/${U}`, `penfii:USER/${U}`, ` penfii:user/${U}`, `penfii:user/${U} `]) expect(parsePenfiiUrl(bad), bad).toBeNull()
  })
  it('draws no chip for an uppercase scheme or a padded destination', () => {
    const { container } = render(<I18nProvider><MarkdownView context="document" source={`[@](PENFII:user/${U}) [@](< penfii:user/${U} >)`} /></I18nProvider>)
    expect(container.querySelector('[data-ref-kind]')).toBeNull()
  })
})

describe('internal images', () => {
  const origin = 'http://app.test'
  const ID = '44444444-4444-4444-8444-444444444444'
  it('accepts only file and attachment content paths', () => {
    expect(isInternalImage(`/v1/files/${ID}/content`, origin)).toBe(true)
    expect(isInternalImage(`/v1/attachments/${ID}/content`, origin)).toBe(true)
    expect(isInternalImage('/v1/auth/logout', origin)).toBe(false)
    expect(isInternalImage(`/v1/files/${ID}/content?x=1`, origin)).toBe(true)
    expect(isInternalImage(`//evil.test/v1/files/${ID}/content`, origin)).toBe(false)
    expect(isInternalImage(`http://evil.test/v1/files/${ID}/content`, origin)).toBe(false)
  })
})

describe('headings, links and diagrams in a conversation', () => {
  it('gives each instance its own heading ids', () => {
    const { container } = render(<I18nProvider><MarkdownView context="conversation" source="# A" /><MarkdownView context="conversation" source="# A" /></I18nProvider>)
    const ids = [...container.querySelectorAll('h1')].map((h) => h.id)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
  })
  it('does not turn a bare in-app URL into a titled chip', () => {
    const url = 'http://localhost:3000/w/11111111-1111-4111-8111-111111111111/docs?doc=33333333-3333-4333-8333-333333333333'
    const { container } = render(<I18nProvider><MarkdownView context="document" source={`<${url}> and [${url}](${url})`} /></I18nProvider>)
    expect(container.querySelector('.link-chip')).toBeNull()
  })
  it('moves within the app for a Ticket key address and a relative in-app path, keeping the words written', () => {
    const navigate = vi.fn()
    const env: RichTextEnv = { workspaceId: 'w1', resolver: { subscribe: () => () => undefined, getVersion: () => 0, want: () => undefined }, space: undefined, navigate }
    const key = `${window.location.origin}/t/PFI-7`
    const { container, getByRole } = render(
      <I18nProvider>
        <RichTextEnvContext.Provider value={env}>
          <MarkdownView context="conversation" source={`[the ticket](/t/PFI-7), ${key}, [the channel](/w/w1/c/c1) and [sign in](/login)`} />
        </RichTextEnvContext.Provider>
      </I18nProvider>,
    )
    const written = getByRole('link', { name: 'the ticket' })
    expect(written.getAttribute('target')).toBeNull()
    fireEvent.click(written)
    expect(navigate).toHaveBeenLastCalledWith('/t/PFI-7')
    // A bare key address stays the address (a key has no title to show), and still opens in the app.
    const bare = getByRole('link', { name: key })
    expect(bare.classList.contains('link-chip')).toBe(false)
    fireEvent.click(bare)
    expect(navigate).toHaveBeenCalledTimes(2)
    fireEvent.click(getByRole('link', { name: 'the channel' }))
    expect(navigate).toHaveBeenLastCalledWith('/w/w1/c/c1')
    // A new-tab click is the browser's.
    fireEvent.click(written, { ctrlKey: true })
    expect(navigate).toHaveBeenCalledTimes(3)
    expect(container.querySelector('a[target="_blank"]')).toBeNull()
    // Any other page of the app is still an ordinary link that opens in this tab.
    expect(getByRole('link', { name: 'sign in' }).getAttribute('href')).toBe('/login')
  })
  it('draws a diagram in a conversation only when asked', async () => {
    const { container, getByRole } = render(<I18nProvider><MarkdownView context="conversation" source={'```mermaid\ngraph TD; A-->B\n```'} /></I18nProvider>)
    expect(container.querySelector('img')).toBeNull()
    fireEvent.click(getByRole('button', { name: /draw the diagram/i }))
    await waitFor(() => expect(container.querySelector('.md-diagram img')).not.toBeNull())
  })
})

describe('diagrams render one at a time (M18 #7)', () => {
  it('the second diagram starts only when the first has finished', async () => {
    const mermaid = (await import('mermaid')).default as unknown as { render: Mock<(id: string, source: string) => Promise<{ svg: string }>> }
    mermaid.render.mockClear()
    let finish: (value: { svg: string }) => void = () => {}
    mermaid.render.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const { container } = view('```mermaid\ngraph TD; A-->B\n```\n\n```mermaid\ngraph TD; C-->D\n```')
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1))
    // Every pending job settles in microtasks once the library is loaded: drain them, the second must still be waiting.
    await act(async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve() })
    expect(mermaid.render).toHaveBeenCalledTimes(1)
    await act(async () => { finish({ svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' }) })
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(container.querySelectorAll('.md-diagram img')).toHaveLength(2))
  })
})
