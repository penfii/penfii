import GithubSlugger from 'github-slugger'
import type { Root, Heading, Definition } from 'mdast'
import { isPenfiiUrl, parsePenfiiUrl, type ParsedRef } from './reference'

type AnyNode = {
  type: string
  children?: AnyNode[]
  value?: string
  url?: string
  alt?: string | null
  identifier?: string
  label?: string
  depth?: number
  data?: Record<string, unknown>
  position?: { start: { offset?: number } }
}
type Tree = Root & AnyNode

function walk(node: AnyNode, visit: (node: AnyNode) => void) {
  visit(node)
  node.children?.forEach((child) => walk(child, visit))
}

function text(value: string): AnyNode {
  return { type: 'text', value }
}

type HastNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[]; position?: { start: { offset?: number }; end: { offset?: number } } }

/**
 * Every top-level block is marked with where its source starts and ends (`data-source-start`, `data-source-end`), so a
 * place in a Doc is found by what the block is, not by counting blocks (CC-12b: an HTML block, a comment or a footnote is
 * not drawn as one element of its own). An HTML block shown as text gets a plain `div` of its own.
 */
export function rehypeSourcePlaces() {
  return (tree: { children: HastNode[] }) => {
    tree.children = tree.children.map((child) => {
      const start = child.position?.start.offset
      const end = child.position?.end.offset
      if (start === undefined || end === undefined) return child
      const place = { dataSourceStart: String(start), dataSourceEnd: String(end) }
      if (child.type === 'element') return { ...child, properties: { ...child.properties, ...place } }
      if (child.type === 'text' && (child.value ?? '').trim() !== '') return { type: 'element', tagName: 'div', properties: { className: ['md-html'], ...place }, children: [child], position: child.position }
      return child
    })
  }
}

/** The source place of a top-level block, as attributes for a component that draws it in an element of its own. */
export function sourcePlace(node: unknown): Record<string, string> {
  const properties = (node as HastNode | undefined)?.properties
  const start = properties?.dataSourceStart
  const end = properties?.dataSourceEnd
  return typeof start === 'string' && typeof end === 'string' ? { 'data-source-start': start, 'data-source-end': end } : {}
}

/** Raw HTML is never executed or kept as markup: it is shown as the text the writer typed, so nothing vanishes. */
export function remarkHtmlAsText() {
  return (tree: Root) => {
    walk(tree as Tree, (node) => {
      if (node.type === 'html') node.type = 'text'
    })
  }
}

function definitions(tree: AnyNode): Map<string, string> {
  const map = new Map<string, string>()
  walk(tree, (node) => {
    if (node.type === 'definition' && node.identifier && node.url !== undefined && !map.has(node.identifier)) map.set(node.identifier, (node as unknown as Definition).url)
  })
  return map
}

/**
 * Settles every `penfii:` link of a body once, for the renderer and for `parseRefs` alike (CONTRACT 2.2):
 * a well-formed link or reference-style link stays a link with its destination normalised; an autolink `<penfii:…>`, a link whose
 * destination is not exactly one form, and an image of anything but a file become the literal text a reader would see.
 */
export function settlePenfiiLinks(tree: Root, source: string): void {
  const defs = definitions(tree as Tree)
  const fix = (parent: AnyNode) => {
    if (!parent.children) return
    const next: AnyNode[] = []
    for (const child of parent.children) {
      const url = child.type === 'linkReference' || child.type === 'imageReference' ? defs.get(child.identifier ?? '') : child.url
      if ((child.type === 'link' || child.type === 'linkReference') && url !== undefined && isPenfiiUrl(url)) {
        const ref = parsePenfiiUrl(url)
        const start = child.position?.start.offset
        const autolink = child.type === 'link' && start !== undefined && source[start] === '<'
        fix(child)
        if (autolink) next.push(text(url))
        else if (ref) next.push({ type: 'link', url: `penfii:${ref.kind}/${ref.id}`, children: child.children })
        else next.push(...(child.children ?? []))
        continue
      }
      if ((child.type === 'image' || child.type === 'imageReference') && url !== undefined && isPenfiiUrl(url)) {
        const ref = parsePenfiiUrl(url)
        if (ref && (ref.kind === 'file' || ref.kind === 'restricted')) next.push({ type: 'image', url: `penfii:${ref.kind}/${ref.id}`, alt: child.alt ?? '' })
        else next.push(text(child.alt ?? ''))
        continue
      }
      fix(child)
      next.push(child)
    }
    parent.children = next
  }
  fix(tree as Tree)
}

export function remarkPenfiiLinks() {
  return (tree: Root, file: { value: unknown }) => settlePenfiiLinks(tree, String(file.value))
}

/** The distinct references of a settled tree, in document order. Code is not parsed, so nothing in it counts. */
export function collectRefs(tree: Root): ParsedRef[] {
  const seen = new Set<string>()
  const out: ParsedRef[] = []
  walk(tree as Tree, (node) => {
    if ((node.type !== 'link' && node.type !== 'image') || !node.url) return
    const ref = parsePenfiiUrl(node.url)
    if (!ref || seen.has(`${ref.kind}/${ref.id}`)) return
    seen.add(`${ref.kind}/${ref.id}`)
    out.push(ref)
  })
  return out
}

export type HeadingEntry = { level: number; text: string; id: string }

function headingText(heading: AnyNode): string {
  let value = ''
  walk(heading, (inner) => { if (typeof inner.value === 'string') value += inner.value })
  return value
}

/** Heading ids by GitHub's slug rules (Korean kept, duplicates numbered). One function for the rendered ids and the outline. */
export function headingEntries(tree: Root, prefix: string): HeadingEntry[] {
  const slugger = new GithubSlugger()
  const entries: HeadingEntry[] = []
  walk(tree as Tree, (node) => {
    if (node.type !== 'heading') return
    const value = headingText(node).trim()
    entries.push({ level: (node as unknown as Heading).depth, text: value, id: `${prefix}${slugger.slug(value) || 'section'}` })
  })
  return entries
}

export function remarkHeadingIds(prefix: string) {
  return (tree: Root) => {
    const entries = headingEntries(tree, prefix)
    let index = 0
    walk(tree as Tree, (node) => {
      if (node.type !== 'heading') return
      const data = (node.data ??= {})
      data.hProperties = { ...(data.hProperties as object | undefined), id: entries[index]?.id }
      index += 1
    })
  }
}

const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:'])

/**
 * What an address may be: http(s), mailto, a path inside the app, a `#` anchor, or exactly one of the `penfii:` forms. Everything
 * else (javascript:, data:, vbscript:, file:, `//host`, an address with credentials, a malformed `penfii:`) becomes ''.
 */
export function safeUrl(value: string): string {
  const url = value.trim()
  if (url === '') return ''
  if (isPenfiiUrl(url)) return parsePenfiiUrl(url) ? url : ''
  if (/^(\/(?!\/|\\)|#|\.\.?\/|\?)/.test(url)) return url
  try {
    const parsed = new URL(url)
    if (!SAFE_SCHEMES.has(parsed.protocol)) return ''
    if (parsed.username !== '' || parsed.password !== '') return ''
    return url
  } catch {
    return ''
  }
}

/** The only paths an image may be fetched from: a file's or an attachment's content (the server checks the viewer on every read). */
const IMAGE_PATH = /^\/v1\/(?:files|attachments)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/content$/i

/**
 * An image is fetched only from this app, and only from a file or attachment content address (never another API path:
 * a reader's browser must not be made to call arbitrary routes). Anything else is offered as a link.
 */
export function isInternalImage(src: string, origin: string): boolean {
  try {
    const url = new URL(src, origin)
    return url.origin === origin && !/^\/[/\\]/.test(src) && IMAGE_PATH.test(url.pathname)
  } catch { return false }
}
