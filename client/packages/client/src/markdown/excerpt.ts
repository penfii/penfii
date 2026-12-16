import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import type { Root } from 'mdast'
import { collectRefs, headingEntries, settlePenfiiLinks, type HeadingEntry } from './plugins'
import { parsePenfiiUrl, type ParsedRef } from './reference'
import { readingPlugins } from './reading'

// Excerpts and references follow the server's reading (CommonMark + GFM); heading ids follow the renderer's (M54).
const parser = unified().use(remarkParse).use(remarkGfm)
const reading = unified().use(remarkParse).use(readingPlugins)

function parse(source: string, by: typeof parser = parser): Root {
  const tree = by.parse(source)
  settlePenfiiLinks(tree, source)
  return tree
}

type Node = { type: string; url?: string; alt?: string | null; value?: string; children?: Node[] }
const BLOCKS = new Set(['paragraph', 'heading', 'listItem', 'blockquote', 'tableRow', 'tableCell', 'table', 'list', 'thematicBreak', 'break'])

/** A name for a reference this reader may see (L23); without one, the neutral mark stays. */
export type ExcerptLabel = (ref: ParsedRef) => string | undefined

function excerptOf(node: Node, label?: ExcerptLabel): string {
  switch (node.type) {
    // Code blocks and markup are never part of an excerpt; inline code and plain text are.
    case 'code':
    case 'html':
    case 'definition':
      return ''
    case 'image': {
      const ref = node.url ? parsePenfiiUrl(node.url) : null
      return ref?.kind === 'restricted' ? '' : (node.alt ?? '')
    }
    case 'link': {
      // A reference never contributes a name: one neutral mark per kind.
      const ref = node.url ? parsePenfiiUrl(node.url) : null
      if (ref?.kind === 'restricted') return ''
      if (ref?.kind === 'user') return `@${label?.(ref) ?? ''}`
      if (ref?.kind === 'ticket' || ref?.kind === 'doc' || ref?.kind === 'record') return label?.(ref) ?? '#'
      return (node.children ?? []).map((child) => excerptOf(child, label)).join('')
    }
    case 'inlineCode':
    case 'text':
      return node.value ?? ''
    default:
      return (node.children ?? []).map((child) => excerptOf(child, label) + (BLOCKS.has(child.type) ? ' ' : '')).join('')
  }
}

/**
 * Plain text for a place that cannot show a body (a quote, a copy, a list line), by the same rules as the server's excerpt
 * (derive.json): syntax stripped, code blocks and raw markup dropped, whitespace collapsed, cut at `max` characters with an
 * ellipsis. People are `@`, Tickets, Docs and records `#`, a hidden reference nothing: by itself an excerpt never carries a name
 * or title. A host that knows what this reader may see passes `label` to name them (`@name`, a Ticket's key, a Doc's title).
 */
export function markdownExcerpt(source: string, max: number, label?: ExcerptLabel): string {
  const text = excerptOf(parse(source) as Node, label).replace(/\s+/g, ' ').trim()
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max)).join('').trimEnd()}…`
}

/** The distinct references of a body in document order (CONTRACT 2.2): the same set the server derives. Code is never parsed. */
export function parseRefs(source: string): ParsedRef[] {
  return collectRefs(parse(source))
}

/** The headings of a body with the ids MarkdownView gives them (same prefix), for an outline. */
export function markdownHeadings(source: string, idPrefix = 'md-'): HeadingEntry[] {
  return headingEntries(parse(source, reading), idPrefix)
}

/** `link`: `[x](penfii:…)` / `![x](penfii:…)`; `reference`: `[x][r]`; `definition`: the `[r]: penfii:…` line; `autolink`: `<penfii:…>` (not a reference to the server). */
export type RefSpan = { start: number; end: number; ref: ParsedRef; form: 'link' | 'reference' | 'definition' | 'autolink' }

/**
 * Where each link that names a `penfii:` destination sits in the source, as character offsets, in document order. Only what the
 * parser reads as a link counts: a literal `[x](penfii:user/…)` in a code span or fence or a malformed destination is not a span.
 * For a host that rewrites references in text (a copy), never by pattern. Reference-style links and their definitions and
 * autolinks are listed too (`form`), so a copy can leave no id behind.
 */
export function referenceSpans(source: string): RefSpan[] {
  const tree = parser.parse(source) as Node
  type Pos = { position?: { start: { offset?: number }; end: { offset?: number } } }
  const definitions = new Map<string, ParsedRef>()
  const collect = (node: Node & { identifier?: string }) => {
    if (node.type === 'definition' && node.url && node.identifier) {
      const ref = parsePenfiiUrl(node.url)
      if (ref && !definitions.has(node.identifier)) definitions.set(node.identifier, ref)
    }
    for (const child of node.children ?? []) collect(child)
  }
  collect(tree)
  const out: RefSpan[] = []
  const visit = (node: Node & Pos & { identifier?: string }) => {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start !== undefined && end !== undefined) {
      if ((node.type === 'link' || node.type === 'image') && node.url) {
        const ref = parsePenfiiUrl(node.url)
        if (ref) out.push({ start, end, ref, form: source[start] === '<' ? 'autolink' : 'link' })
        return // a reference has no references inside it
      }
      if ((node.type === 'linkReference' || node.type === 'imageReference') && node.identifier) {
        const ref = definitions.get(node.identifier)
        if (ref) { out.push({ start, end, ref, form: 'reference' }); return }
      }
      if (node.type === 'definition' && node.url) {
        const ref = parsePenfiiUrl(node.url)
        if (ref) { out.push({ start, end, ref, form: 'definition' }); return }
      }
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(tree)
  return out
}
