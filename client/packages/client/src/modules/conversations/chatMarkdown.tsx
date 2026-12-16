import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import type { MessageAttachment } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import { useRichTextEnv } from '../../markdown/env'
import type { FileResolution, ParsedRef } from '../../markdown/reference'
import { previewKind } from '../files/kind'
import type { DisplayNames } from '../../markdown/env'
import type { Candidate, MentionProvider } from '../markdown-editor/types'
import { useQuery } from '@tanstack/react-query'
import { queries } from '../../queries'
import { objectRows, withWriter } from '../references/mentionRows'
import type { MentionCandidate } from './useMentionSearch'

/** The size the server limits: the UTF-8 bytes of the stored text (CONTRACT 5.1). */
export function markdownBytes(text: string): number {
  return new TextEncoder().encode(text).length
}

/** A blank body (only white space) is not a message; a message with files may be blank (CONTRACT 5.2). */
export const isBlankMarkdown = (text: string): boolean => text.trim().length === 0

// The renderer (Markdown parser, highlighter) is a chunk of its own: the first screen does not carry it (the bundle budget).
const MarkdownView = lazy(() => import('../../markdown/MarkdownView').then((module) => ({ default: module.MarkdownView })))

/**
 * The text shown before the renderer's chunk has arrived: link syntax is reduced to its label and nothing with `penfii:` (an id or a
 * token) is shown. Not a parser: the chunk replaces it within moments, so it only has to be calm and safe.
 */
export function plainFallback(source: string): string {
  return source
    .replace(/^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*\S.*$/gm, '') // link reference definitions
    .replace(/!?\[([^\]]*)\]\([^)\n]*\)/g, '$1') // [label](dest) and ![alt](dest)
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, '$1') // [label][ref]
    .replace(/<(https?:[^>\s]*)>/gi, '$1') // a web address stays readable (a plain webhook post stores it as <…>)
    .replace(/<[a-z][a-z0-9+.-]*:[^>\s]*>/gi, '') // other autolinks
    .replace(/penfii:[^\s)>\]]+/g, '') // anything left that names an object
}

/**
 * A message, a thread reply, a quote or a history entry: the shared renderer, line breaks as written. Until its chunk has
 * arrived (once per visit) the text is shown as typed, line breaks kept.
 */
export function ChatBody({ source, names, attachments }: { source: string; names?: DisplayNames; attachments?: MessageAttachment[] }) {
  // A file link in a message is opened through the message's own attachment (the route the server checks for this message);
  // a file the message does not carry has no address here.
  const resolveFile = useMemo(() => (id: string): FileResolution => {
    const found = attachments?.find((item) => item.fileId.toLowerCase() === id.toLowerCase())
    if (found?.state !== 'AVAILABLE') return { state: 'missing' }
    const kind = previewKind(found.mime)
    return { state: 'ok', kind: kind === 'csv' ? 'file' : kind, name: found.filename, url: `/v1/attachments/${found.id}/content`, mime: found.mime ?? undefined, size: found.byteSize }
  }, [attachments])
  return (
    <Suspense fallback={<div className="md-body md-pending" data-context="conversation">{plainFallback(source)}</div>}>
      <MarkdownView source={source} context="conversation" names={names} resolveFile={resolveFile} />
    </Suspense>
  )
}

/** One plain line of a body by the shared excerpt rules; the first paint is the text with its white space collapsed. */
export function useMarkdownExcerpt(source: string | null | undefined, max: number, label?: (ref: ParsedRef) => string | undefined): string {
  const [excerpt, setExcerpt] = useState<{ source: string; max: number; text: string } | null>(null)
  useEffect(() => {
    if (source == null) return
    let live = true
    void import('../../markdown/excerpt').then((module) => {
      if (live) setExcerpt({ source, max, text: module.markdownExcerpt(source, max, label) })
    })
    return () => { live = false }
  }, [source, max, label])
  if (source == null) return ''
  return excerpt?.source === source && excerpt.max === max ? excerpt.text : plainFallback(source).replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * What `@` offers the shared Editor: the people the conversation's search finds, then (once something is typed) the Tickets and
 * Docs the writer can read. Labels are for the list only; the Editor writes a neutral link with the id (CONTRACT 2.2).
 * People who are not in the channel are marked, as before.
 */
export function useChatMentions(searchPeople: ((query: string) => Promise<MentionCandidate[]>) | null | undefined): MentionProvider | undefined {
  const { t, locale } = useI18n()
  const env = useRichTextEnv()
  const searchObjects = env?.searchReferences
  const me = useQuery(queries.me()).data
  return useMemo(() => {
    if (!searchPeople && !searchObjects) return undefined
    return {
      search: async (query, signal, kind) => {
        const wantPeople = Boolean(searchPeople) && (kind === undefined || kind === 'USER')
        const wantObjects = Boolean(searchObjects) && query.trim() !== '' && kind !== 'USER'
        const [people, objects] = await Promise.allSettled([
          wantPeople ? searchPeople!(query) : Promise.resolve<MentionCandidate[]>([]),
          wantObjects ? searchObjects!(query, signal, kind === 'TICKET' || kind === 'DOC' ? kind : undefined) : Promise.resolve(null),
        ])
        // One side failing leaves the other; both failing is the list's error (Try again).
        if (people.status === 'rejected' && objects.status === 'rejected') throw people.reason
        const labels = { restricted: t('mention.restricted'), self: t('mention.self'), locale }
        let rows: Candidate[] = []
        if (people.status === 'fulfilled') {
          for (const person of people.value) {
            rows.push({ kind: 'USER', id: person.id, label: person.name, name: person.name, sublabel: [person.detail, person.member ? null : t('mention.nonMember')].filter(Boolean).join(' · ') || undefined })
          }
          if (wantPeople) rows = withWriter(rows, me, query, labels)
        }
        if (objects.status === 'fulfilled' && objects.value) {
          rows.push(...objectRows([...objects.value.tickets, ...objects.value.docs], labels))
        }
        return rows
      },
    }
  }, [searchPeople, searchObjects, t, locale, me])
}

/**
 * A message as copied text: the Markdown the writer typed, with every person written as `@name`, every Ticket or Doc as the
 * address this reader may open (or neutral words), and nothing for a hidden reference or a record. A copy never carries an id.
 * Only real reference links are rewritten (the renderer's own parse): the same characters in a code span or a fence stay as typed.
 */
export async function copyableMarkdown(
  source: string,
  nameOf: (userId: string) => string | undefined,
  referenceText: (kind: 'TICKET' | 'DOC', id: string) => string,
  unknownPerson: string,
): Promise<string> {
  const { referenceSpans } = await import('../../markdown/excerpt')
  let out = source
  // From the end, so the offsets of the earlier spans stay right.
  for (const { start, end, ref, form } of [...referenceSpans(source)].reverse()) {
    let text = ''
    // A definition line and an autolink carry only the address: they leave nothing behind.
    if (form === 'definition' || form === 'autolink') text = ''
    else if (ref.kind === 'user') text = `@${nameOf(ref.id) ?? unknownPerson}`
    else if (ref.kind === 'ticket') text = referenceText('TICKET', ref.id)
    else if (ref.kind === 'doc') text = referenceText('DOC', ref.id)
    else if (ref.kind === 'file') text = /^!?\[(.*?)\](?:\(|\[)/s.exec(source.slice(start, end))?.[1] ?? '' // the file's name as written, never its id
    out = out.slice(0, start) + text + out.slice(end)
  }
  return out
}
