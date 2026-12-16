import type { Message, Ticket } from '@penfii/contracts'
import { api } from '../../api'
import type { DisplayNames } from '../../markdown/env'
import { literalMarkdown } from './literalMarkdown'
import type { ChatSource } from './panelParam'

const TITLE_MAX = 120
const KEY = (messageId: string) => `penfii.ticketFromChat.${messageId}`

/** The title is a plain excerpt. The description can carry source that is usable on a new Ticket. */
export type ChatPrefill = { title: string; descriptionMd: string }

const USER_LINK = /\[@\]\(penfii:user\/([0-9a-f-]{36})\)/gi

/**
 * The title is the first line as plain text (a mention shows the person's name). The description quotes the message's own
 * Markdown (CA-18), so the Ticket says where it came from. Files and hidden references belong to the message: their ids/tokens cannot be carried into a new Ticket,
 * so only those links are taken out (a file leaves its name as plain text, a hidden reference nothing); the rest of the Markdown, tables
 * and code included, stays as written.
 */
export async function prefillFromMessage(message: Message, names: DisplayNames = {}): Promise<ChatPrefill> {
  return prefillFromMarkdown(message.bodyMd ?? '', names)
}

/** The same rules for any Markdown text taken from elsewhere (a message, a Doc comment). */
export async function prefillFromMarkdown(source: string, names: DisplayNames = {}): Promise<ChatPrefill> {
  // The parser is loaded when a Ticket is made from a message, not with the first screen.
  const { markdownExcerpt, referenceSpans } = await import('../../markdown/excerpt')
  const who = (id: string) => names[id.toLowerCase()] ?? names[id]
  const lines = source
    .split(/\r?\n/)
    .map((line) => markdownExcerpt(line.replace(USER_LINK, (match, id: string) => (who(id) ? `@${who(id)}` : match)), 200))
  const first = lines.find(Boolean) ?? ''
  const title = first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1)}…` : first
  const bound = referenceSpans(source).filter((span) => span.ref.kind === 'file' || span.ref.kind === 'restricted')
  if (bound.length === 0) return { title, descriptionMd: quote(source) }
  let descriptionMd = ''
  let at = 0
  for (const span of bound) {
    descriptionMd += source.slice(at, span.start) + unboundText(source.slice(span.start, span.end), span.form, span.ref.kind)
    at = span.end
  }
  descriptionMd += source.slice(at)
  return { title, descriptionMd: quote(descriptionMd.replace(/[ \t]+$/gm, '').trim()) }
}

/** The message as a Markdown quote: every line behind `> `, an empty line as `>`. */
export function quote(markdown: string): string {
  const text = markdown.trim()
  if (!text) return ''
  return text.split(/\r?\n/).map((line) => (line.trim() ? `> ${line}` : '>')).join('\n')
}

/** What stays of a bound link: a file's name as literal text; nothing of a hidden reference, a definition or an autolink. */
function unboundText(text: string, form: 'link' | 'reference' | 'definition' | 'autolink', kind: string): string {
  if (kind !== 'file' || form === 'definition' || form === 'autolink') return ''
  const label = /^!?\[((?:\\.|[^\]\\])*)\]/.exec(text)?.[1] ?? ''
  return literalMarkdown(label.replace(/\\(.)/g, '$1'))
}

/** Kept for the tab, so reloading the page with the form open does not lose the starting text. */
export function rememberPrefill(messageId: string, prefill: ChatPrefill): void {
  try {
    sessionStorage.setItem(KEY(messageId), JSON.stringify(prefill))
  } catch {
    // The form simply starts empty.
  }
}

export function recallPrefill(messageId: string): ChatPrefill | null {
  try {
    const raw = sessionStorage.getItem(KEY(messageId))
    if (!raw) return null
    const prefill = JSON.parse(raw) as ChatPrefill & { description?: string }
    return { title: prefill.title, descriptionMd: prefill.descriptionMd ?? literalMarkdown(prefill.description ?? '') }
  } catch {
    return null
  }
}

export function forgetPrefill(messageId: string): void {
  try {
    sessionStorage.removeItem(KEY(messageId))
  } catch {
    // Nothing to forget.
  }
}

/**
 * Tells the thread the Ticket was made: an ordinary reply in the message's thread whose text links to the
 * Ticket. The message is the existing kind, so it is listed, read and kept like any other.
 *
 * The Ticket is a reference, so each reader sees its current key and title only when they may open it; nothing of
 * it is copied into the message. A retry for the same Ticket uses the same key, so it never posts the notice twice.
 */
export async function announceTicket(source: ChatSource, ticket: Ticket, text: string): Promise<void> {
  // A Ticket reference (CA-18, L17): it shows as the Ticket's chip (key, title, state) to whoever may open it, and as a
  // neutral mark to anyone else; no address or id is written out.
  await api.sendMessage(source.conversationId, { bodyMd: `${literalMarkdown(text)} [#](penfii:ticket/${ticket.id})`, threadRootId: source.threadRootId, replyToId: null }, announcementKey(ticket.id))
  forgetPrefill(source.messageId)
}

/** One notice per Ticket: the same key for every attempt. */
function announcementKey(ticketId: string): string {
  return `ticket-from-chat-${ticketId}`
}
