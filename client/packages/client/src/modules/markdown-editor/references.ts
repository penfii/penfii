/**
 * The stored Markdown forms of CONTRACT.md 2.2 and 3. The Editor writes exactly these and nothing else: the label is the
 * neutral one (never a title or a name), the id is a lower-case UUID.
 */
export type CandidateKind = 'USER' | 'TICKET' | 'DOC'
export type FileKind = 'image' | 'video' | 'audio' | 'file'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string): boolean {
  return UUID.test(value)
}

/** `[@](penfii:user/<id>)`, `[#](penfii:ticket/<id>)`, `[doc](penfii:doc/<id>)`; null for an id that is not a UUID (the server would refuse it). */
export function referenceMarkdown(kind: CandidateKind, id: string): string | null {
  if (!isUuid(id)) return null
  const lower = id.toLowerCase()
  if (kind === 'USER') return `[@](penfii:user/${lower})`
  if (kind === 'TICKET') return `[#](penfii:ticket/${lower})`
  return `[doc](penfii:doc/${lower})`
}

const escapeLabel = (name: string) => name.replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1')

/** `![name](penfii:file/<id>)` for an image, video or audio, `[name](penfii:file/<id>)` for any other file. */
export function fileMarkdown(file: { id: string; name: string; kind: FileKind }): string | null {
  if (!isUuid(file.id)) return null
  const label = escapeLabel(file.name)
  const target = `penfii:file/${file.id.toLowerCase()}`
  return file.kind === 'file' ? `[${label}](${target})` : `![${label}](${target})`
}

/** Words of a link: the characters that would end or reopen the label are escaped. */
export const escapeWords = (words: string): string => words.replace(/([\\[\]])/g, '\\$1')

/** An address written into `](...)`: no character that could close the destination or start a tag. */
export const escapeAddress = (address: string): string => address.replace(/[()<> ]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)

const FILE_LINK = /!?\[(?:[^\]\\\r\n]|\\.)*\]\(penfii:file\/[0-9a-f-]{36}\)/gi

/** A loaded template's file links belong to the template, not to the text it is inserted into: they are taken out and counted. */
export function dropFileLinks(text: string): { text: string; dropped: number } {
  let dropped = 0
  const out = text.replace(FILE_LINK, () => {
    dropped += 1
    return ''
  })
  return { text: out, dropped }
}

/**
 * Where a finished upload is written at `at` (CC-24). A picture, video or sound is a paragraph of its own (inside a
 * sentence it would sit on the text's baseline), and the caret waits on the line after it, where the next file of the
 * same choice goes too. Another file is a link in the sentence, with a space on each side.
 */
export function placeFile(value: string, at: number, markdown: string): { value: string; start: number; end: number } {
  if (markdown.startsWith('!')) {
    const before = value.slice(0, at).replace(/[ \t]+$/, '')
    const after = value.slice(at).replace(/^[ \t]+/, '')
    const lead = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
    const tail = after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n'
    const caret = before.length + lead.length + markdown.length + tail.length
    return { value: before + lead + markdown + tail + after, start: caret, end: caret }
  }
  const before = value.slice(0, at)
  const after = value.slice(at)
  const lead = before === '' || /\s$/.test(before) ? '' : ' '
  const tail = /^\s/.test(after) ? '' : ' '
  const caret = at + lead.length + markdown.length + tail.length
  return { value: before + lead + markdown + tail + after, start: caret, end: caret }
}
