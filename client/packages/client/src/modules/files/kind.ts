/**
 * How an attachment is shown. The lists are the browser's side of the server's inline list
 * (`INLINE_MIME` in core-api): a type outside them is a compact file card with a download, whatever
 * its name says, and HTML or SVG are never on them. The `mime` is the one the server detected from
 * the file's bytes.
 */
export type PreviewKind = 'image' | 'video' | 'audio' | 'csv' | 'pdf' | 'file'

/** The types the server will show in place. Document blocks and message previews both use these. */
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export const VIDEO_TYPES = ['video/mp4', 'video/webm'] as const
export const AUDIO_TYPES = ['audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4'] as const

const IMAGE = new Set<string>(IMAGE_TYPES)
const VIDEO = new Set<string>(VIDEO_TYPES)
const AUDIO = new Set<string>(AUDIO_TYPES)

export function previewKind(mime: string | null | undefined): PreviewKind {
  if (!mime) return 'file'
  if (IMAGE.has(mime)) return 'image'
  if (VIDEO.has(mime)) return 'video'
  if (AUDIO.has(mime)) return 'audio'
  if (mime === 'text/csv') return 'csv'
  // The server's detected type, from the file's own bytes; the name's extension never makes a file a PDF here.
  if (mime === 'application/pdf') return 'pdf'
  return 'file'
}

/** A kind a person recognises, shown on a file card instead of a MIME type (CA-13c). */
export type FileKind = 'pdf' | 'text' | 'image' | 'video' | 'audio' | 'sheet' | 'document' | 'slides' | 'archive'

const BY_EXTENSION: Record<string, FileKind> = {
  pdf: 'pdf', txt: 'text', md: 'text', log: 'text', json: 'text', csv: 'sheet', tsv: 'sheet', xls: 'sheet', xlsx: 'sheet', ods: 'sheet',
  doc: 'document', docx: 'document', odt: 'document', rtf: 'document', hwp: 'document', hwpx: 'document', ppt: 'slides', pptx: 'slides', odp: 'slides', key: 'slides',
  zip: 'archive', gz: 'archive', tgz: 'archive', '7z': 'archive', rar: 'archive', tar: 'archive',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', heic: 'image', svg: 'image',
  mp4: 'video', webm: 'video', mov: 'video', mp3: 'audio', wav: 'audio', ogg: 'audio', m4a: 'audio',
}

/**
 * The kind from the detected type where it says one, else from the name's extension; null when neither tells (the card
 * then shows only the size; an unknown extension in capitals would say no more than the name already does).
 */
export function fileKind(filename: string, mime: string | null | undefined): FileKind | null {
  if (mime === 'application/pdf') return 'pdf'
  if (mime?.startsWith('image/')) return 'image'
  if (mime?.startsWith('video/')) return 'video'
  if (mime?.startsWith('audio/')) return 'audio'
  if (mime === 'text/csv') return 'sheet'
  if (mime?.startsWith('text/')) return 'text'
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase()
  return (extension && BY_EXTENSION[extension]) || null
}
