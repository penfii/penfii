import type { Root } from 'mdast'

/**
 * PFI-050: an address written into plain text (a webhook, a chat line) opens exactly what it says. GFM's autolink literal
 * links more than that (a `www.` or e-mail word, a Korean particle written straight after the address, any length, a host
 * the browser reads differently from the text). The renderer keeps only what these rules link; the rest stays text, as
 * written, so nothing is lost.
 */

/** A stretch of text that is either plain or an http(s) address found in it. */
export type TextPiece = { text: string; href?: string }

// Printable ASCII an address may hold, without the characters that close or quote it in running text (< > " ` { } | \ ^).
// Anything else ends the address: a space, a line break, a Korean particle written straight after it, an angle bracket.
const CANDIDATE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi
const TRAILING = /[.,;:!?'*]/
const PAIRS: Readonly<Record<string, string>> = { ')': '(', ']': '[' }
const MAX_URL_LENGTH = 2048

function trimEnd(candidate: string): string {
  let url = candidate
  for (;;) {
    const last = url.charAt(url.length - 1)
    if (TRAILING.test(last)) {
      url = url.slice(0, -1)
      continue
    }
    const open = PAIRS[last]
    if (open !== undefined) {
      const opens = url.split(open).length - 1
      const closes = url.split(last).length - 1
      // A closing bracket belongs to the address only when the address opened it ("…/Foo_(bar)"), not when the sentence did.
      if (closes > opens) {
        url = url.slice(0, -1)
        continue
      }
    }
    return url
  }
}

function isSafeHttpUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === ''
}

/**
 * Whether `url` is shown as a link. It must be an http(s) address with no credentials and with a host that is what it looks
 * like: a DNS name with a dot (or the page's own host, which may be one word), or an IPv4 / IPv6 address, written the way the
 * browser reads it. A host written with percent escapes, hexadecimal or octal digits, or a short form is not linked (the text
 * would say one thing and open another).
 */
export function linkableAddress(url: string): boolean {
  if (url.length > MAX_URL_LENGTH || !isSafeHttpUrl(url)) return false
  const authority = /^https?:\/\/([^/?#]*)/i.exec(url)?.[1] ?? ''
  if (authority.includes('%')) return false
  const parsed = new URL(url)
  const typed = authority.replace(/:\d*$/, '').toLowerCase()
  if (parsed.hostname !== typed) return false
  if (parsed.hostname.startsWith('[')) return true
  // The page's own host may be one word (`localhost`, a server on a private network). Another one-word host is more likely
  // the front of an address cut by a letter the pattern does not accept than a place anyone linked to.
  if (parsed.hostname === 'localhost' || parsed.hostname === globalThis.location?.hostname) return true
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(parsed.hostname)
}

/**
 * Cuts plain text into pieces, the http(s) addresses in it marked with their `href`. Only an address written out in full
 * (`https://…`) counts; a bare `www.example.com` or `mailto:` is left as text. The href is the text itself, so what is shown
 * is what opens. Nothing is added, removed or reordered: joining the pieces gives the input back.
 */
export function splitLinks(text: string): TextPiece[] {
  if (!/https?:\/\//i.test(text)) return [{ text }]
  const pieces: TextPiece[] = []
  let from = 0
  for (const match of text.matchAll(CANDIDATE)) {
    const start = match.index
    // `xhttps://…` and `a.https://…` are not an address that starts there.
    if (start > 0 && /[A-Za-z0-9+.\-_]/.test(text.charAt(start - 1))) continue
    // Far past the limit even before the sentence's punctuation is taken off: not worth trimming one character at a time.
    if (match[0].length > 2 * MAX_URL_LENGTH) continue
    const url = trimEnd(match[0])
    if (!linkableAddress(url)) continue
    if (start > from) pieces.push({ text: text.slice(from, start) })
    pieces.push({ text: url, href: url })
    from = start + url.length
  }
  if (from < text.length) pieces.push({ text: text.slice(from) })
  return pieces.length > 0 ? pieces : [{ text }]
}

type Node = { type: string; url?: string; value?: string; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } }

/**
 * Applies the rules above to the links GFM found in running text (the autolink literal) and to `<https://…>` autolinks.
 * A link written as `[words](address)` is the writer's own and is left to the renderer's URL policy (`safeUrl`).
 */
export function settleAutolinks(tree: Root, source: string): void {
  const fix = (parent: Node) => {
    if (!parent.children) return
    const next: Node[] = []
    for (const child of parent.children) {
      const start = child.position?.start.offset
      const end = child.position?.end.offset
      if (child.type !== 'link' || start === undefined || end === undefined || source[start] === '[') {
        fix(child)
        next.push(child)
        continue
      }
      const written = source.slice(start, end)
      if (written.startsWith('<')) {
        // `<…>`: what is between the brackets is the address. An http(s) one must pass the checks; mailto and the rest are the
        // renderer's (`safeUrl`, and `penfii:` was settled before).
        const inner = written.slice(1, -1)
        if (/^https?:/i.test(inner) && !linkableAddress(inner)) next.push({ type: 'text', value: inner })
        else next.push(child)
        continue
      }
      // A literal: only a full http(s) address that does not start inside a word, cut where these rules end it.
      const before = start > 0 ? source.charAt(start - 1) : ''
      const pieces = /^https?:\/\//i.test(written) && !/[A-Za-z0-9+.\-_]/.test(before) ? splitLinks(written) : [{ text: written }]
      for (const piece of pieces) {
        next.push(piece.href ? { type: 'link', url: piece.href, children: [{ type: 'text', value: piece.text }] } : { type: 'text', value: piece.text })
      }
    }
    parent.children = next
  }
  fix(tree as unknown as Node)
}

export function remarkSafeAutolinks() {
  return (tree: Root, file: { value: unknown }) => settleAutolinks(tree, String(file.value))
}
