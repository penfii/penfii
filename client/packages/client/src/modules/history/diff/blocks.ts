import { unified } from 'unified'
import remarkParse from 'remark-parse'
import type { Code, List, ListItem, Nodes, Root, RootContent, Table } from 'mdast'
import { readingPlugins } from '../../../markdown/reading'

/**
 * A text cut into the parts that are compared (PFI-347): paragraphs, headings, list items, quotes, tables, code. Each part
 * keeps the Markdown that draws it alone, the words a reader sees, and what of it is form rather than words.
 */

export type BlockKind = 'paragraph' | 'heading' | 'item' | 'quote' | 'table' | 'code' | 'mermaid' | 'html' | 'other'

export type Block = {
  kind: BlockKind
  /** Draws this part alone. The number of a numbered item is the one it had. */
  source: string
  /** What a reader reads, without the form. */
  text: string
  /** The form: heading level, list marker, task state, code language, inline marks. */
  shape: string
  links: string[]
  /** How deep a list item is nested; 0 elsewhere. */
  depth: number
  /** Heading level. */
  level?: number
  list?: 'bullet' | 'number'
  checked?: boolean
  /** The words of a table, by row and cell. */
  cells?: string[][]
}

const parser = unified().use(remarkParse).use(readingPlugins)

type Read = { text: string; links: string[]; marks: string[] }

const BLOCK_PARTS = new Set(['paragraph', 'heading', 'code', 'listItem', 'tableRow', 'blockquote', 'table', 'list'])

/** The words, addresses and inline marks of a node, in reading order. */
function read(node: Nodes, into: Read = { text: '', links: [], marks: [] }): Read {
  const start = into.text.length
  const { type } = node
  if (type === 'text' || type === 'inlineCode' || type === 'code' || type === 'html') into.text += node.value
  else if (type === 'image') {
    into.text += node.alt ?? ''
    into.links.push(node.url)
  } else if (type === 'break') into.text += '\n'
  else {
    if (type === 'link') into.links.push(node.url)
    for (const [index, child] of ('children' in node ? node.children : []).entries()) {
      if (index > 0 && BLOCK_PARTS.has(child.type)) into.text += '\n'
      read(child, into)
    }
  }
  if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete' || node.type === 'inlineCode') {
    into.marks.push(`${node.type}:${start}-${into.text.length}`)
  }
  return into
}

/** The lines of a node as if it stood at the start of a line. */
function cut(source: string, from: number, to: number, column: number): string {
  const indent = new RegExp(`^ {0,${column - 1}}`)
  return source.slice(from, to).split('\n').map((line, index) => (index === 0 ? line : line.replace(indent, ''))).join('\n').trimEnd()
}

type Cutting = { source: string; definitions: string; blocks: Block[] }

function push(into: Cutting, node: Nodes, block: Omit<Block, 'text' | 'links' | 'source' | 'depth'> & { source?: string; depth?: number; content?: Read }) {
  const { content = read(node), source, depth = 0, shape, ...rest } = block
  const from = node.position!.start
  const own = source ?? cut(into.source, from.offset!, node.position!.end.offset!, from.column)
  into.blocks.push({
    ...rest,
    depth,
    source: into.definitions ? `${own}\n\n${into.definitions}` : own,
    text: content.text,
    links: content.links,
    shape: [shape, ...content.marks].join(' '),
  })
}

function listItem(into: Cutting, list: List, item: ListItem, depth: number) {
  const own = item.children.filter((child) => child.type !== 'list')
  const nested = item.children.filter((child): child is List => child.type === 'list')
  const from = item.position!.start
  const end = own.length === item.children.length ? item.position!.end.offset! : (own.at(-1)?.position!.end.offset ?? from.offset!)
  const content = own.reduce<Read>((all, child, index) => { if (index > 0) all.text += '\n'; return read(child, all) }, { text: '', links: [], marks: [] })
  const kind = list.ordered ? 'number' : 'bullet'
  const checked = typeof item.checked === 'boolean' ? item.checked : undefined
  push(into, item, {
    kind: 'item', list: kind, checked, depth, content, source: cut(into.source, from.offset!, end, from.column),
    shape: `${kind}:${depth}${checked === undefined ? '' : checked ? ':done' : ':open'}`,
  })
  for (const inner of nested) for (const child of inner.children) listItem(into, inner, child, depth + 1)
}

function block(into: Cutting, node: RootContent) {
  const { type } = node
  if (type === 'definition') return
  if (type === 'list') {
    for (const item of node.children) listItem(into, node, item, 0)
  } else if (type === 'paragraph') push(into, node, { kind: 'paragraph', shape: 'p' })
  else if (type === 'heading') push(into, node, { kind: 'heading', level: node.depth, shape: `h${node.depth}` })
  else if (type === 'blockquote') push(into, node, { kind: 'quote', shape: `quote ${node.children.map((child) => child.type).join(',')}` })
  else if (type === 'table') {
    const cells = (node as Table).children.map((row) => row.children.map((cell) => read(cell).text))
    push(into, node, { kind: 'table', cells, shape: `table ${(node as Table).align?.join(',') ?? ''}` })
  } else if (type === 'code') {
    const { lang } = node as Code
    push(into, node, { kind: lang?.toLowerCase() === 'mermaid' ? 'mermaid' : 'code', shape: `code ${lang ?? ''}` })
  } else if (type === 'html') push(into, node, { kind: 'html', shape: 'html' })
  else push(into, node, { kind: 'other', shape: type })
}

export function blocksOf(source: string): Block[] {
  const tree = parser.parse(source) as Root
  // Reference definitions draw nothing themselves; each part takes them along, so that its references still resolve.
  const definitions = tree.children.filter((node) => node.type === 'definition').map((node) => source.slice(node.position!.start.offset, node.position!.end.offset)).join('\n')
  const into: Cutting = { source, definitions, blocks: [] }
  for (const node of tree.children) block(into, node)
  return into.blocks
}
