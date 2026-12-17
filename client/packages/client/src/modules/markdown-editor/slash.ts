import { clampTable, type FormatCommand, type MermaidExample } from './format'
import { chordOf, shortcutText } from './shortcuts'

/** What a slash entry does once chosen. `open` hands over to another menu or a picker; the others are formats. */
export type SlashAction =
  | { type: 'format'; command: FormatCommand }
  | { type: 'open'; target: 'mention' | 'emoji' | 'template' | 'file' }

export type SlashItem = {
  id: string
  /** Names the writer may type, in both languages (lower case). Jamo matching works on the Korean ones. */
  keywords: string[]
  action: SlashAction
  /** Text of the entry that depends on the argument typed after the name (`table 4x3`). */
  arg?: 'table' | 'language' | 'mermaid'
  /**
   * The Markdown the entry writes, shown beside its name (PFI-125). `{text}` and `{title}` stand for the placeholder words
   * the editor puts in the text, which the caller writes in the writer's language. The entries that open a picker show the
   * character that opens the same picker by typing (`@`, `:`); a file or a template has none. slash.test.ts checks every
   * format entry against what `runFormat` really writes.
   */
  syntax?: string
}

export const SLASH_ITEMS: SlashItem[] = [
  { id: 'h1', keywords: ['h1', 'heading1', 'title', '제목1', '제목', '큰제목'], action: { type: 'format', command: { kind: 'heading', level: 1 } }, syntax: '#' },
  { id: 'h2', keywords: ['h2', 'heading2', 'heading', '제목2', '제목', '중제목'], action: { type: 'format', command: { kind: 'heading', level: 2 } }, syntax: '##' },
  { id: 'h3', keywords: ['h3', 'heading3', '제목3', '제목', '작은제목'], action: { type: 'format', command: { kind: 'heading', level: 3 } }, syntax: '###' },
  { id: 'bold', keywords: ['bold', 'strong', '굵게', '볼드'], action: { type: 'format', command: { kind: 'bold' } }, syntax: '**{text}**' },
  { id: 'italic', keywords: ['italic', 'emphasis', '기울임', '이탤릭'], action: { type: 'format', command: { kind: 'italic' } }, syntax: '*{text}*' },
  { id: 'strike', keywords: ['strike', 'strikethrough', '취소선'], action: { type: 'format', command: { kind: 'strike' } }, syntax: '~~{text}~~' },
  { id: 'quote', keywords: ['quote', 'blockquote', '인용'], action: { type: 'format', command: { kind: 'quote' } }, syntax: '>' },
  { id: 'bullet', keywords: ['bullet', 'list', 'ul', '글머리', '목록', '리스트'], action: { type: 'format', command: { kind: 'bullet' } }, syntax: '-' },
  { id: 'ordered', keywords: ['numbered', 'ordered', 'ol', '번호', '번호목록'], action: { type: 'format', command: { kind: 'ordered' } }, syntax: '1.' },
  { id: 'task', keywords: ['task', 'todo', 'checklist', 'checkbox', '체크리스트', '할일', '체크'], action: { type: 'format', command: { kind: 'task' } }, syntax: '- [ ]' },
  { id: 'code', keywords: ['code', '코드'], arg: 'language', action: { type: 'format', command: { kind: 'codeBlock' } }, syntax: '```' },
  { id: 'inlineCode', keywords: ['inlinecode', 'monospace', '인라인코드'], action: { type: 'format', command: { kind: 'code' } }, syntax: '`{text}`' },
  { id: 'table', keywords: ['table', 'grid', '표', '테이블'], arg: 'table', action: { type: 'format', command: { kind: 'table' } }, syntax: '| --- |' },
  { id: 'mermaid', keywords: ['mermaid', 'diagram', 'chart', '다이어그램', '머메이드', '도표'], arg: 'mermaid', action: { type: 'format', command: { kind: 'mermaid' } }, syntax: '```mermaid' },
  { id: 'link', keywords: ['link', 'url', '링크', '주소'], action: { type: 'format', command: { kind: 'link' } }, syntax: '[{title}](URL)' },
  { id: 'file', keywords: ['file', 'attach', 'upload', 'image', '첨부', '파일', '이미지', '업로드'], action: { type: 'open', target: 'file' } },
  { id: 'reference', keywords: ['reference', 'mention', 'ticket', 'doc', 'person', '참조', '멘션', '티켓', '문서', '사람'], action: { type: 'open', target: 'mention' }, syntax: '@' },
  { id: 'emoji', keywords: ['emoji', 'smile', '이모지', '이모티콘'], action: { type: 'open', target: 'emoji' }, syntax: ':' },
  { id: 'template', keywords: ['template', '템플릿', '서식'], action: { type: 'open', target: 'template' } },
]

/** What a slash entry shows beside its name: the Markdown it writes and the key chord that does the same, when it has them. */
export function slashHint(item: SlashItem, words: { text: string; title: string }, mac?: boolean): { syntax?: string; shortcut?: string } {
  const chord = item.action.type === 'format' ? chordOf(item.action.command) : undefined
  return {
    syntax: item.syntax?.replace('{text}', words.text).replace('{title}', words.title),
    shortcut: chord ? shortcutText(chord, mac) : undefined,
  }
}

const CHOSEONG = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'
/** The initial consonants of a Korean text (`표` -> `ㅍ`), so `ㅍ` finds it before the syllable is finished. */
export function initials(text: string): string {
  let out = ''
  for (const ch of text) {
    const code = ch.charCodeAt(0)
    out += code >= 0xac00 && code <= 0xd7a3 ? CHOSEONG[Math.floor((code - 0xac00) / 588)]! : ch
  }
  return out
}
const isJamo = (text: string) => /^[ㄱ-ㅎㅏ-ㅣ]+$/.test(text)
const clean = (text: string) => text.toLowerCase().replace(/\s+/g, '')

function matches(item: SlashItem, name: string): number {
  if (name === '') return 1
  const q = clean(name)
  let best = 0
  for (const word of item.keywords) {
    const w = clean(word)
    if (w === q) best = Math.max(best, 4)
    else if (w.startsWith(q)) best = Math.max(best, 3)
    else if (w.includes(q)) best = Math.max(best, 2)
    else if (isJamo(q) && initials(w).startsWith(q)) best = Math.max(best, 2)
    else if (isJamo(q) && initials(w).includes(q)) best = Math.max(best, 1)
  }
  return best
}

export type SlashRow = { item: SlashItem; action: SlashAction; argText?: string }

/** The entries for what was typed after `/`: the first word names the entry, a second word is its argument. Entries whose provider is missing are left out. */
export function slashRows(query: string, available: { files: boolean; mentions: boolean; emoji: boolean; templates: boolean }): SlashRow[] {
  const [name = '', ...rest] = query.split(' ')
  const arg = rest.join(' ').trim()
  const rows: Array<SlashRow & { score: number; order: number }> = []
  SLASH_ITEMS.forEach((item, order) => {
    if (item.action.type === 'open') {
      const target = item.action.target
      if (target === 'file' && !available.files) return
      if (target === 'mention' && !available.mentions) return
      if (target === 'emoji' && !available.emoji) return
      if (target === 'template' && !available.templates) return
    }
    const score = matches(item, name)
    if (score === 0) return
    // An argument only makes sense for the entries that take one.
    if (arg !== '' && !item.arg) return
    rows.push({ item, action: withArg(item, arg), argText: arg || undefined, score, order })
  })
  rows.sort((a, b) => b.score - a.score || a.order - b.order)
  return rows.map(({ item, action, argText }) => ({ item, action, argText }))
}

function withArg(item: SlashItem, arg: string): SlashAction {
  if (arg === '' || item.action.type !== 'format') return item.action
  if (item.arg === 'table') {
    const match = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(arg)
    if (!match) return item.action
    const { rows, cols } = clampTable(Number(match[1]), Number(match[2]))
    return { type: 'format', command: { kind: 'table', rows, cols } }
  }
  if (item.arg === 'language') {
    const language = /^[\w+#.-]{1,24}$/.test(arg) ? arg : ''
    return { type: 'format', command: { kind: 'codeBlock', language: language === 'plain' || language === 'text' ? '' : language } }
  }
  if (item.arg === 'mermaid') {
    const example = (['flowchart', 'sequence', 'class'] as const).find((name) => name.startsWith(arg.toLowerCase()))
    return { type: 'format', command: { kind: 'mermaid', example: example as MermaidExample | undefined } }
  }
  return item.action
}
