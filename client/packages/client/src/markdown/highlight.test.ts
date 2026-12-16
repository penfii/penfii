import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HIGHLIGHT_SLICE_CHARS, highlightCode, resolveHighlightLanguage, tokenizeInSlices } from './highlight'
import { HIGHLIGHT_ENTRY_MAX_BYTES, clearHighlightCache, estimateHighlightBytes, type HighlightLines } from './highlightCache'

const LINE = 'const value = "a fairly ordinary line of code";'

function blockOf(lines: number): string {
  return Array.from({ length: lines }, () => LINE).join('\n')
}

function textOf(lines: HighlightLines): string {
  return lines.map((tokens) => tokens.map((token) => token.text).join('')).join('\n')
}

/** An engine that makes each line one token and records the slices it is given and the state each continues from. */
function recordingEngine(onSlice: (code: string) => void = () => {}) {
  const slices: { code: string; from: unknown }[] = []
  const engine = {
    codeToTokens: (code: string, options: { grammarState?: unknown }) => {
      slices.push({ code, from: options.grammarState })
      onSlice(code)
      return {
        tokens: code.split('\n').map((content) => [{ content, color: '#D73A49', offset: 0 }]),
        grammarState: { after: slices.length },
        fg: '',
        bg: '',
      }
    },
  } as unknown as Parameters<typeof tokenizeInSlices>[0]
  return { engine, slices }
}

describe('tokenizeInSlices', () => {
  it('tokenizes a short block in one pass, without waiting', async () => {
    const { engine, slices } = recordingEngine()
    const lines = await tokenizeInSlices(engine, 'a\nb', 'typescript', 'github-light', undefined, 10)
    expect(lines).toEqual([[{ text: 'a', color: '#D73A49' }], [{ text: 'b', color: '#D73A49' }]])
    expect(slices).toEqual([{ code: 'a\nb', from: undefined }])
  })

  it('cuts only between lines, carries the state on, keeps a long line whole, and keeps a last empty line', async () => {
    const { engine, slices } = recordingEngine()
    const source = 'aaaa\nbbbb\ncc\nLONG-LINE-OVER-THE-SLICE\ndd\r\nee\n'
    const lines = await tokenizeInSlices(engine, source, 'typescript', 'github-light', undefined, 10)
    expect(slices.map((slice) => slice.code)).toEqual(['aaaa\nbbbb', 'cc', 'LONG-LINE-OVER-THE-SLICE', 'dd\nee\n'])
    expect(slices.map((slice) => slice.from)).toEqual([undefined, { after: 1 }, { after: 2 }, { after: 3 }])
    expect(lines?.map((line) => line[0].text)).toEqual(['aaaa', 'bbbb', 'cc', 'LONG-LINE-OVER-THE-SLICE', 'dd', 'ee', ''])
  })

  it('lets other work run between two slices', async () => {
    const order: string[] = []
    const { engine } = recordingEngine((code) => order.push(code))
    setTimeout(() => order.push('timer'), 0)
    await tokenizeInSlices(engine, 'aaaa\nbbbb\ncccc', 'typescript', 'github-light', undefined, 4)
    expect(order).toEqual(['aaaa', 'timer', 'bbbb', 'cccc'])
  })

  it('stops between two slices once the signal aborts', async () => {
    const work = new AbortController()
    const { engine, slices } = recordingEngine(() => work.abort())
    expect(await tokenizeInSlices(engine, 'aaaa\nbbbb\ncccc', 'typescript', 'github-light', work.signal, 4)).toBeUndefined()
    expect(slices).toHaveLength(1)
  })
})

const SAMPLES: Record<string, string> = {
  javascript: 'const n = 1;',
  typescript: 'const userId = "123";\nconsole.log(userId);',
  jsx: 'const View = () => <div />;',
  tsx: 'const View = (): string => <div />;',
  html: '<p class="name">hello</p>',
  css: 'body { color: red; }',
  json: '{ "ok": true }',
  bash: 'echo "$HOME"',
  python: 'def hi():\n    return 1',
  rust: 'fn main() { let x = 1; }',
  sql: 'select id from users;',
  yaml: 'name: penfii\ncount: 1',
  markdown: '# Hello',
}

describe('highlightCode', () => {
  it('colors the supported languages and keeps the source text', async () => {
    for (const [language, source] of Object.entries(SAMPLES)) {
      const lines = await highlightCode(source, language, 'light')
      const text = lines.map((line) => line.map((token) => token.text).join('')).join('\n')
      expect(text, language).toBe(source)
      expect(lines.some((line) => line.some((token) => token.color)), language).toBe(true)
    }
  })

  it('accepts the common aliases', async () => {
    const lines = await highlightCode('echo hi', 'shell', 'light')
    expect(lines.some((line) => line.some((token) => token.color))).toBe(true)
  })

  it('renders an unknown language as the original plaintext', async () => {
    const source = 'const kept = true;'
    const lines = await highlightCode(source, 'unknown-language', 'light')
    expect(lines.flat().map((token) => token.text).join('')).toBe(source)
    expect(lines.flat().every((token) => token.color === undefined)).toBe(true)
  })

  it('treats plaintext and text as plain', () => {
    expect(resolveHighlightLanguage('plaintext', ['typescript'])).toBe('plaintext')
    expect(resolveHighlightLanguage('text', ['typescript'])).toBe('plaintext')
    expect(resolveHighlightLanguage(null, ['typescript'])).toBe('plaintext')
    expect(resolveHighlightLanguage('unknown-language', ['typescript', 'bash'])).toBe('plaintext')
  })

  it('uses a different palette for the dark theme', async () => {
    const source = 'const userId = "123";'
    const light = await highlightCode(source, 'typescript', 'light')
    const dark = await highlightCode(source, 'typescript', 'dark')
    const lightColor = light.flat().find((token) => token.text === 'const')?.color
    const darkColor = dark.flat().find((token) => token.text === 'const')?.color
    expect(lightColor).toBeDefined()
    expect(darkColor).toBeDefined()
    expect(lightColor).not.toBe(darkColor)
  })

  it('colours every token at WCAG AA (4.5:1) or more on the code background of its theme', async () => {
    // The code background is --bg-muted of design/tokens.css (light first, dark second).
    const tokens = readFileSync(join(import.meta.dirname, '../design/tokens.css'), 'utf8')
    const [lightBg, darkBg] = [...tokens.matchAll(/--bg-muted:\s*(#[0-9a-f]{6})/gi)].map((match) => match[1]!)
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const ratio = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05) }
    // Keywords, numbers, strings, comments, types, functions, regexes, tags, attributes, keys and shell variables.
    const samples: Array<[string, string]> = [
      ['typescript', 'import { a } from "b"\n// note\n/* block */\nexport async function f<T extends number>(x: T): Promise<boolean> { const re = /a+b/g; return x > 0 && re.test(`${x}`) ? true : null }\nclass K { #p = 1.5e3 }'],
      ['python', '# note\ndef f(x: int) -> str:\n    return f"{x!r}" if x else None  # tail'],
      ['html', '<!-- note --><div class="a" data-x=\'1\'>&amp;<b>t</b></div>'],
      ['css', '/* note */ .a > #b:hover { color: #fff; margin: 0 2px !important; }'],
      ['json', '{ "key": [1, true, null, "v"] }'],
      ['bash', '# note\nexport A=1; echo "$A" | grep -n x && ls -la ~/'],
      ['yaml', '# note\nkey: value\nlist: [1, true]\nanchor: &a x'],
      ['rust', 'fn main() { let v: Vec<u8> = vec![1]; println!("{}", v.len()); } // note'],
      ['sql', 'SELECT a, COUNT(*) FROM t WHERE b = \'x\' -- note'],
      ['markdown', '# Title\n*em* **strong** `code` [l](u)\n> quote\n- item'],
    ]
    for (const [theme, bg] of [['light', lightBg!], ['dark', darkBg!]] as const) {
      const low = new Set<string>()
      for (const [language, source] of samples) {
        for (const token of (await highlightCode(source, language, theme)).flat()) {
          if (token.color && ratio(token.color.slice(0, 7), bg) < 4.5) low.add(`${language} ${JSON.stringify(token.text)} ${token.color} ${ratio(token.color.slice(0, 7), bg).toFixed(2)}`)
        }
      }
      expect([...low], theme).toEqual([])
    }
  })

  it('reuses the lines of the same block, alias and theme, and keeps the themes apart', async () => {
    clearHighlightCache()
    const source = 'const reused = 1;'
    const first = await highlightCode(source, 'ts', 'light')
    expect(await highlightCode(source, 'typescript', 'light')).toBe(first)
    expect(await highlightCode(source, ' TS ', 'light')).toBe(first)
    const dark = await highlightCode(source, 'ts', 'dark')
    expect(dark).not.toBe(first)
    expect(await highlightCode(source, 'typescript', 'dark')).toBe(dark)
    expect(await highlightCode(source, 'ts', 'light')).toBe(first)
  })

  // The cache's own limits are checked with made-up tokens in highlightCache.test.ts. Here the real engine's lines go
  // in, a little below and a little above the entry limit (not megabytes of code: the engine takes about 0.5 ms per
  // kB, and several times that on a CI runner).
  it('keeps a block just under the entry limit and shows, without keeping, one just over it', async () => {
    clearHighlightCache()
    const [one] = await highlightCode(LINE, 'typescript', 'light')
    // Each line adds its text to the key and to the tokens, a newline to the key, and the per-token and per-line costs.
    const perLine = estimateHighlightBytes(`${LINE}\n`, [one])
    const under = blockOf(Math.floor((HIGHLIGHT_ENTRY_MAX_BYTES * 0.95) / perLine))
    const over = blockOf(Math.ceil((HIGHLIGHT_ENTRY_MAX_BYTES * 1.05) / perLine))

    const kept = await highlightCode(under, 'typescript', 'light')
    expect(estimateHighlightBytes(under, kept)).toBeLessThan(HIGHLIGHT_ENTRY_MAX_BYTES * 0.97)
    expect(await highlightCode(under, 'typescript', 'light')).toBe(kept)

    const shown = await highlightCode(over, 'typescript', 'light')
    expect(estimateHighlightBytes(over, shown)).toBeGreaterThan(HIGHLIGHT_ENTRY_MAX_BYTES)
    expect(textOf(shown)).toBe(over)
    expect(shown.every((tokens) => tokens.some((token) => token.color))).toBe(true)
    expect(await highlightCode(over, 'typescript', 'light')).not.toBe(shown)
    expect(await highlightCode(under, 'typescript', 'light')).toBe(kept)
  })

  it('colors a long block in slices as in one pass, across a comment and a string that span two slices', async () => {
    const comment = Array.from({ length: 80 }, (_, index) => ` * note ${String(index)} about the code`)
    const template = Array.from({ length: 80 }, (_, index) => `text ${String(index)} inside a template`)
    let source = blockOf(Math.floor((HIGHLIGHT_SLICE_CHARS - 1000) / (LINE.length + 1)))
    source += `\n/*\n${comment.join('\n')}\n */\n`
    const commentEnd = source.length
    source += blockOf(Math.floor((HIGHLIGHT_SLICE_CHARS * 2 - 1000 - source.length) / (LINE.length + 1)))
    const templateStart = source.length
    source += `\nconst message = \`\n${template.join('\n')}\n\`\nconst after = 1;`
    // Slices end at the last line that fits, so the cuts fall a few characters before each multiple of the slice size.
    expect(source.indexOf('/*')).toBeLessThan(HIGHLIGHT_SLICE_CHARS - 200)
    expect(commentEnd).toBeGreaterThan(HIGHLIGHT_SLICE_CHARS + 200)
    expect(templateStart).toBeLessThan(HIGHLIGHT_SLICE_CHARS * 2 - 200)
    expect(source.indexOf('const after')).toBeGreaterThan(HIGHLIGHT_SLICE_CHARS * 2 + 200)

    const lines = await highlightCode(source, 'typescript', 'light')
    expect(textOf(lines)).toBe(source)
    const at = (text: string) => lines[source.split('\n').indexOf(text)]
    // The colours a short block gets in one pass: a comment, a template string and a keyword.
    const [[commentColor], [templateColor], [keywordColor]] = (await highlightCode('/* c */\n`t`\nconst', 'typescript', 'light')).map((line) => line.map((token) => token.color))
    expect(new Set([commentColor, templateColor, keywordColor]).size).toBe(3)
    for (const line of comment) expect(new Set(at(line).map((token) => token.color)), line).toEqual(new Set([commentColor]))
    for (const line of template) expect(new Set(at(line).map((token) => token.color)), line).toEqual(new Set([templateColor]))
    expect(at('const after = 1;').find((token) => token.text === 'const')?.color).toBe(keywordColor)
  })

  it('does not keep a long block whose session ended between two of its slices', async () => {
    clearHighlightCache()
    await highlightCode('const ready = 1;', 'typescript', 'light')
    const source = blockOf(Math.ceil((HIGHLIGHT_SLICE_CHARS * 3) / (LINE.length + 1)))
    const pending = highlightCode(source, 'typescript', 'light')
    // This timer was set first, so it runs after the first slice and before the second.
    await new Promise((resolve) => setTimeout(resolve, 0))
    clearHighlightCache()
    const lines = await pending
    expect(textOf(lines)).toBe(source)
    const again = await highlightCode(source, 'typescript', 'light')
    expect(again).not.toBe(lines)
    expect(await highlightCode(source, 'typescript', 'light')).toBe(again)
  })

  it('gives the plain lines back, and keeps nothing, for a block no longer shown', async () => {
    clearHighlightCache()
    const source = blockOf(Math.ceil((HIGHLIGHT_SLICE_CHARS * 3) / (LINE.length + 1)))
    const shown = new AbortController()
    const pending = highlightCode(source, 'typescript', 'light', shown.signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    shown.abort()
    const lines = await pending
    expect(textOf(lines)).toBe(source)
    expect(lines.flat().every((token) => token.color === undefined)).toBe(true)
    const colored = await highlightCode(source, 'typescript', 'light')
    expect(colored.flat().some((token) => token.color)).toBe(true)
    expect(await highlightCode(source, 'typescript', 'light')).toBe(colored)
  })

  it('does not keep a result whose session ended while it was being highlighted', async () => {
    clearHighlightCache()
    const pending = highlightCode('const earlier = "person";', 'typescript', 'light')
    clearHighlightCache()
    const lines = await pending
    expect(lines.flat().map((token) => token.text).join('')).toBe('const earlier = "person";')
    const again = await highlightCode('const earlier = "person";', 'typescript', 'light')
    expect(again).not.toBe(lines)
    expect(await highlightCode('const earlier = "person";', 'typescript', 'light')).toBe(again)
  })
})
