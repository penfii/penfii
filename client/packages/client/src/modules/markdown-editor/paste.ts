import { escapeAddress, escapeWords } from './references'

/**
 * What a paste writes when the clipboard holds more than its plain text says (CC-18, CC-19a): cells from a spreadsheet
 * become a GFM table, and a copied page keeps its links, headings, lists, bold, code, quotes and tables, each in its
 * place. Null: the browser pastes the plain text as before. The HTML is read in an inert document (`DOMParser`: nothing
 * in it runs or loads) and only its text and web addresses are written out; no HTML is ever inserted. No visible word
 * of the copied HTML is dropped (review R2): what cannot be kept as structure is kept as text.
 */
export function pastedMarkdown({ html, text }: { html: string; text: string }): string | null {
  const doc = html.trim() ? new DOMParser().parseFromString(html, 'text/html') : null
  if (doc && worthConverting(doc.body)) {
    const out = blocks(doc.body).join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
    return out === '' ? null : out
  }
  const cells = tabRows(text)
  return cells ? gfmTable(cells.map((row) => row.map(textCell))) : null
}

/** Rows of tab-separated cells: at least two rows of the same width, at least two columns. */
function tabRows(text: string): string[][] | null {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  if (lines.length < 2 || !lines.every((line) => line.includes('\t'))) return null
  const rows = lines.map((line) => line.split('\t'))
  const width = rows[0]!.length
  return width >= 2 && rows.every((row) => row.length === width) ? rows : null
}

/** A plain-text cell: one line, backslash and bar escaped so the words show as they were. */
const textCell = (value: string) => value.replace(/\s+/g, ' ').trim().replace(/\\/g, '\\\\').replace(/\|/g, '\\|')

/** The first row is the header (GFM needs one). Short rows are filled with empty cells. Cells are already escaped. */
function gfmTable(rows: string[][]): string {
  const width = Math.max(0, ...rows.map((row) => row.length))
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ')} |`
  return [line(rows[0]!), `| ${Array(width).fill('---').join(' | ')} |`, ...rows.slice(1).map(line)].join('\n')
}

const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'IMG', 'SVG', 'IFRAME', 'OBJECT', 'META', 'LINK', 'TITLE', 'HEAD'])
const BLOCK = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'ASIDE', 'NAV', 'FIGURE', 'FIGCAPTION', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'DL', 'DT', 'DD', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'CAPTION', 'HR'])
const BLOCK_SELECTOR = [...BLOCK].join(', ')
const CODE = new Set(['CODE', 'KBD', 'SAMP', 'TT'])

const tagOf = (node: Node) => (node.nodeType === Node.ELEMENT_NODE ? (node as Element).tagName : '')

const webAddress = (element: Element) => {
  const href = element.getAttribute('href')?.trim() ?? ''
  return /^https?:\/\/\S/i.test(href) ? href : null
}

function isBold(element: Element): boolean {
  const weight = (element as HTMLElement).style?.fontWeight ?? ''
  if (weight === 'normal' || (/^\d+$/.test(weight) && Number(weight) < 600)) return false
  return element.tagName === 'B' || element.tagName === 'STRONG' || weight === 'bold' || (/^\d+$/.test(weight) && Number(weight) >= 600)
}

/** A table that is a grid of data: at least two rows and two columns, and no table inside it. */
function isDataTable(table: HTMLTableElement): boolean {
  const rows = [...table.rows]
  return rows.length >= 2 && Math.max(0, ...rows.map((row) => row.cells.length)) >= 2 && table.querySelector('table') === null
}

/** Converting is worth it only when there is something plain text loses. */
function worthConverting(body: HTMLElement): boolean {
  if ([...body.querySelectorAll('a')].some((a) => webAddress(a))) return true
  if (body.querySelector('h1, h2, h3, h4, h5, h6, ul li, ol li, pre, code, kbd, samp, blockquote')) return true
  if ([...body.querySelectorAll('table')].some((table) => isDataTable(table as HTMLTableElement))) return true
  return [...body.querySelectorAll('b, strong, span')].some((element) => isBold(element) && (element.textContent ?? '').trim() !== '')
}

/** A code span around words: a backtick run longer than any inside, and a space where the words touch a backtick. */
function codeSpan(words: string): string {
  if (words.trim() === '') return words
  const ticks = '`'.repeat(Math.max(0, ...(words.match(/`+/g) ?? []).map((run) => run.length)) + 1)
  const pad = words.startsWith('`') || words.endsWith('`') ? ' ' : ''
  return `${ticks}${pad}${words}${pad}${ticks}`
}

/**
 * The words of an inline run: links with their web address, bold as `**`, code as a code span; anything else as its
 * text. Inside a link (`plain`) marks are left out, since the label's words are escaped.
 */
function inline(node: Node, plain = false): string {
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').replace(/\s+/g, ' ')
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const element = node as Element
  if (SKIP.has(element.tagName)) return ''
  if (element.tagName === 'BR') return '\n'
  // A block met inside an inline run (a cell's paragraphs, a link around a heading) still parts its words.
  const apart = BLOCK.has(element.tagName) ? ' ' : ''
  if (element.tagName === 'A') {
    const words = [...element.childNodes].map((child) => inline(child, true)).join('').replace(/\s+/g, ' ').trim()
    const address = webAddress(element)
    return address && words && !plain ? `[${escapeWords(words)}](${escapeAddress(address)})` : words
  }
  if (CODE.has(element.tagName)) {
    const words = (element.textContent ?? '').replace(/\s+/g, ' ')
    return plain ? words : codeSpan(words)
  }
  const strong = !plain && isBold(element)
  const inner = [...element.childNodes].map((child) => inline(child, plain || strong)).join('')
  if (!strong || inner.trim() === '') return apart + inner + apart
  // The marks hug the words; spaces stay outside, or `**` would not be emphasis.
  const lead = /^\s*/.exec(inner)![0]
  const tail = /\s*$/.exec(inner)![0]
  return `${apart}${lead}**${inner.trim()}**${tail}${apart}`
}

/** The blocks of an element, in order: the caller separates them by a blank line. */
function blocks(element: Element): string[] {
  const out: string[] = []
  let run = ''
  const flush = () => {
    const words = run.split('\n').map((line) => line.trim()).join('\n').trim()
    if (words) out.push(words)
    run = ''
  }
  for (const child of element.childNodes) {
    const tag = tagOf(child)
    if (SKIP.has(tag)) continue
    // An inline element that holds blocks (Google Docs wraps a whole selection in one <b>) is read as a container.
    const container = tag !== '' && !BLOCK.has(tag) && !CODE.has(tag) && tag !== 'A' && (child as Element).querySelector(BLOCK_SELECTOR) !== null
    if (!BLOCK.has(tag) && !container) {
      run += inline(child)
      continue
    }
    flush()
    out.push(...block(child as Element))
  }
  flush()
  return out
}

/** One block element as Markdown blocks. */
function block(el: Element): string[] {
  const tag = el.tagName
  if (/^H[1-6]$/.test(tag)) {
    const words = inline(el).replace(/\s+/g, ' ').trim()
    return words ? [`${'#'.repeat(Number(tag[1]))} ${words}`] : []
  }
  if (tag === 'UL' || tag === 'OL') {
    const list = listLines(el)
    return list ? [list] : []
  }
  if (tag === 'TABLE') return tableBlocks(el as HTMLTableElement)
  if (tag === 'PRE') return [fence(el)]
  if (tag === 'BLOCKQUOTE') {
    const inner = blocks(el).join('\n\n')
    return inner ? [inner.split('\n').map((line) => (line === '' ? '>' : `> ${line}`)).join('\n')] : []
  }
  if (tag === 'HR') return []
  return blocks(el)
}

/** A data table as a GFM table, with links, bold and code kept in its cells; any other table as the text of its cells. */
function tableBlocks(table: HTMLTableElement): string[] {
  // A caption is written as a line above the table.
  const caption = table.caption ? blocks(table.caption).join(' ').replace(/\s+/g, ' ').trim() : ''
  return caption ? [caption, ...tableBody(table)] : tableBody(table)
}

function tableBody(table: HTMLTableElement): string[] {
  const rows = [...table.rows]
  if (!isDataTable(table)) return rows.flatMap((row) => [...row.cells].flatMap((cell) => blocks(cell)))
  const cellOf = (cell: Element) => [...cell.childNodes].map((child) => inline(child)).join('').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|')
  return [gfmTable(rows.map((row) => [...row.cells].map(cellOf)))]
}

/** PRE as a fence: its lines exactly as they were, the fence longer than any backtick run inside. */
function fence(pre: Element): string {
  const text = preText(pre).replace(/\n$/, '')
  const ticks = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)))
  const language = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/.exec(`${pre.className} ${pre.querySelector('code')?.className ?? ''}`)?.[1] ?? ''
  return `${ticks}${language}\n${text}\n${ticks}`
}

function preText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (tagOf(node) === 'BR') return '\n'
  if (SKIP.has(tagOf(node))) return ''
  return [...node.childNodes].map(preText).join('')
}

/**
 * A list. An item's parts stay in their order: its words, then any table, code or quote as a block under it, nested lists
 * indented by the width of the marker above. When the item opens with a block, the block starts on the marker's line:
 * a marker alone on its line followed by a blank line would be read as an empty item (CommonMark).
 */
function listLines(list: Element): string {
  const ordered = list.tagName === 'OL'
  const lines: string[] = []
  let number = Number(list.getAttribute('start')) || 1
  for (const item of list.children) {
    if (item.tagName !== 'LI') continue
    const marker = ordered ? `${String(number)}. ` : '- '
    number += 1
    const under = (text: string) => text.split('\n').map((line) => (line === '' ? '' : ' '.repeat(marker.length) + line)).join('\n')
    const parts: Array<{ kind: 'words' | 'block' | 'list'; text: string }> = []
    let words = ''
    const flush = () => {
      const text = words.replace(/\s+/g, ' ').trim()
      if (text) parts.push({ kind: 'words', text })
      words = ''
    }
    for (const child of item.childNodes) {
      const tag = tagOf(child)
      if (SKIP.has(tag)) continue
      if (tag === 'UL' || tag === 'OL') {
        flush()
        const nested = listLines(child as Element)
        if (nested) parts.push({ kind: 'list', text: nested })
      } else if (BLOCK.has(tag) && !(child as Element).querySelector('table, pre, blockquote, ul, ol') && !['TABLE', 'PRE', 'BLOCKQUOTE'].includes(tag)) {
        words += ` ${blocks(child as Element).join(' ')} `
      } else if (BLOCK.has(tag)) {
        // A table, code or quote stays a block of its own under the item.
        flush()
        const made = block(child as Element).join('\n\n')
        if (made) parts.push({ kind: 'block', text: made })
      } else {
        words += inline(child)
      }
    }
    flush()
    const [first, ...rest] = parts
    lines.push(`${marker}${first && first.kind !== 'list' ? under(first.text).slice(marker.length) : ''}`.trimEnd())
    for (const part of first?.kind === 'list' ? parts : rest) lines.push(part.kind === 'list' ? under(part.text) : `\n${under(part.text)}`)
  }
  return lines.join('\n')
}
