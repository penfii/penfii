/**
 * The reference grammar (CONTRACT 2.2): ordinary Markdown links whose destination is `penfii:<kind>/<id>`. The stored label of a
 * person, Ticket, Doc or record link is neutral and never shown: the reader's current name/title (or a neutral chip) is drawn.
 * `restricted` is the opaque token the server puts in place of a reference this viewer may not learn.
 */
export type RefKind = 'user' | 'ticket' | 'doc' | 'record' | 'file' | 'restricted'
/** `id` is a lower-case uuid, or the opaque token for `restricted`. */
export type ParsedRef = { kind: RefKind; id: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TOKEN = /^[A-Za-z0-9_-]{8,64}$/

/** The reference a `penfii:` destination names, or null when it is not exactly (the server's grammar: lower-case scheme and kind, no padding) `penfii:<kind>/<id>` (no query, fragment or extra segment). */
export function parsePenfiiUrl(value: string): ParsedRef | null {
  const match = /^penfii:(user|ticket|doc|record|file|restricted)\/([^/?#\s]+)$/.exec(value)
  if (!match) return null
  const kind = match[1] as RefKind
  const id = match[2]
  if (kind === 'restricted') return TOKEN.test(id) ? { kind, id } : null
  return UUID.test(id) ? { kind, id: id.toLowerCase() } : null
}

export function isPenfiiUrl(value: string): boolean {
  return value.startsWith('penfii:')
}

/** What the app knows about a reference for this viewer now (CONTRACT 10.1). Never network inside render. */
export type RefResolution =
  /** `trashed`: a Doc in the trash that the reader may open (read-only); the chip says so instead of naming it. */
  | { state: 'ok'; label: string; href?: string; icon?: string; trashed?: boolean }
  | { state: 'restricted' }
  | { state: 'missing' }
  | { state: 'loading' }

export type FileResolution =
  | { state: 'ok'; kind: 'image' | 'video' | 'audio' | 'pdf' | 'file'; name: string; url: string; mime?: string; size?: number }
  | { state: 'restricted' | 'missing' | 'loading' }

/** Where a file's bytes are read from. The server checks the attachment relation and the viewer's access on every read. */
export function fileContentUrl(id: string): string {
  return `/v1/files/${id}/content`
}
