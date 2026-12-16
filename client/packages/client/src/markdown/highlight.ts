import { createHighlighterCore, isPlainLang, type GrammarState, type HighlighterCore } from 'shiki/core'
import { highlightGeneration, readHighlight, storeHighlight, type HighlightLines } from './highlightCache'

export type { HighlightToken } from './highlightCache'
export type HighlightTheme = 'light' | 'dark'

const ALIASES: Record<string, string> = {
  text: 'plaintext',
  txt: 'plaintext',
  plain: 'plaintext',
  js: 'javascript',
  ts: 'typescript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  yml: 'yaml',
  md: 'markdown',
}

const THEME_NAMES = {
  light: 'github-light-high-contrast',
  dark: 'github-dark-high-contrast',
} as const

/**
 * Every token colour must reach WCAG AA (4.5:1) on the code background (`--bg-muted`, cream in light and slate in
 * dark). GitHub's plain themes do not (keywords, numbers and comments 2.9 to 4.0:1); the high-contrast ones do, except
 * the light comment grey (4.19:1), which is darkened here.
 */
export const LIGHT_COMMENT = '#57606a'
const lightTheme = () =>
  import('@shikijs/themes/github-light-high-contrast').then(({ default: theme }) => ({
    ...theme,
    tokenColors: theme.tokenColors?.map((rule) => (rule.settings.foreground?.toLowerCase() === '#66707b' ? { ...rule, settings: { ...rule.settings, foreground: LIGHT_COMMENT } } : rule)),
  }))

const SAFE_COLOR = /^#[0-9A-Fa-f]{6}$/

/**
 * A block longer than this is tokenized a slice of whole lines at a time, and the browser handles input and paints
 * between two slices. A slice takes about 5 ms on a fast machine; a 512 KiB block in one pass took 290 ms there and
 * over a second on a slower one. The total time is the same either way. A single line is never cut, so a very long
 * line is one slice.
 */
export const HIGHLIGHT_SLICE_CHARS = 8 * 1024

let highlighterPromise: Promise<HighlighterCore> | null = null

function highlighter(): Promise<HighlighterCore> {
  // The grammars are most of the editor's weight; they load with the first code block, not with the app.
  highlighterPromise ??= createHighlighterCore({
    themes: [lightTheme(), import('@shikijs/themes/github-dark-high-contrast')],
    langs: [
      import('@shikijs/langs/javascript'),
      import('@shikijs/langs/typescript'),
      import('@shikijs/langs/jsx'),
      import('@shikijs/langs/tsx'),
      import('@shikijs/langs/html'),
      import('@shikijs/langs/css'),
      import('@shikijs/langs/json'),
      import('@shikijs/langs/bash'),
      import('@shikijs/langs/python'),
      import('@shikijs/langs/rust'),
      import('@shikijs/langs/sql'),
      import('@shikijs/langs/yaml'),
      import('@shikijs/langs/markdown'),
    ],
    engine: import('shiki/engine/javascript').then(({ createJavaScriptRegexEngine }) => createJavaScriptRegexEngine()),
  }).catch((error: unknown) => {
    // A grammar that did not load (the connection dropped) is fetched again for the next block, instead of leaving
    // every block plain until the page is reloaded.
    highlighterPromise = null
    throw error
  })
  return highlighterPromise
}

export function resolveHighlightLanguage(language: string | null, loaded: readonly string[]): string {
  const raw = language?.trim().toLowerCase() ?? ''
  if (raw.length === 0 || isPlainLang(raw)) return 'plaintext'
  const candidate = ALIASES[raw] ?? raw
  if (isPlainLang(candidate) || loaded.includes(candidate)) return candidate
  return 'plaintext'
}

function plainLines(source: string): HighlightLines {
  return source.split('\n').map((line) => [{ text: line }])
}

type Tokenizer = Pick<HighlighterCore, 'codeToTokens'>

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * The lines of `source`, tokenized `sliceChars` at a time (whole lines, the grammar state carried from one slice to the
 * next, so a comment or string that spans two slices is colored as in one pass). Undefined when `signal` aborts
 * between two slices.
 */
export async function tokenizeInSlices(
  engine: Tokenizer,
  source: string,
  lang: string,
  themeName: string,
  signal?: AbortSignal,
  sliceChars = HIGHLIGHT_SLICE_CHARS,
): Promise<HighlightLines | undefined> {
  const toLines = (code: string, grammarState?: GrammarState) => {
    const result = engine.codeToTokens(code, { lang, theme: themeName, grammarState })
    const lines = result.tokens.map((line) =>
      line.map((token) => {
        const color = token.color && SAFE_COLOR.test(token.color) ? token.color : undefined
        return color ? { text: token.content, color } : { text: token.content }
      }),
    )
    return { lines, state: result.grammarState }
  }
  if (source.length <= sliceChars) return toLines(source).lines
  // The engine splits lines the same way, so the slices give the lines of one pass.
  const sourceLines = source.split(/\r?\n/)
  const lines: HighlightLines = []
  let state: GrammarState | undefined
  let next = 0
  while (next < sourceLines.length) {
    if (next > 0) {
      await nextTask()
      if (signal?.aborted) return undefined
    }
    let end = next + 1
    let chars = sourceLines[next].length
    while (end < sourceLines.length && chars + sourceLines[end].length + 1 <= sliceChars) {
      chars += sourceLines[end].length + 1
      end += 1
    }
    const slice = toLines(sourceLines.slice(next, end).join('\n'), state)
    for (const line of slice.lines) lines.push(line)
    state = slice.state
    next = end
  }
  return lines
}

/**
 * The colored lines of `source`. A long block is tokenized in slices with the browser running between them; when
 * `signal` aborts (the block is no longer shown) the work stops and the plain lines come back, not kept.
 */
export async function highlightCode(
  source: string,
  language: string | null,
  theme: HighlightTheme,
  signal?: AbortSignal,
): Promise<HighlightLines> {
  // Taken before the wait for the grammars: a session that ends meanwhile clears the cache, and this result is then
  // the earlier person's code, to be shown (if anything still shows it) but not kept.
  const startedIn = highlightGeneration()
  try {
    const engine = await highlighter()
    const lang = resolveHighlightLanguage(language, engine.getLoadedLanguages())
    const themeName = THEME_NAMES[theme]
    const key = `${themeName}\0${lang}\0${source}`
    const hit = readHighlight(key)
    if (hit) return hit
    if (signal?.aborted) return plainLines(source)
    const lines = await tokenizeInSlices(engine, source, lang, themeName, signal)
    if (!lines) return plainLines(source)
    storeHighlight(key, lines, startedIn)
    return lines
  } catch {
    return plainLines(source)
  }
}
