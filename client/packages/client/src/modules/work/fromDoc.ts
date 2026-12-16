import { literalMarkdown } from './literalMarkdown'
import { prefillFromMarkdown, quote } from './fromChat'
import type { DocSource } from './panelParam'

const TITLE_MAX = 120
const KEY = (selKey: string) => `penfii.ticketFromDoc.${selKey}`

/**
 * What a Doc line, selection or comment gives a new Ticket: a title, a quote and a link back to the source. All three
 * come from the Doc, so all three are applied only to a target the server says is not wider than the Doc, and are taken
 * out again when the target changes to one that is. `block` is the quote followed by the link, the part of the
 * description that is derived; whatever else the description holds was typed.
 */
export type DocDerived = { title: string; block: string }

/** Kept for the tab, so reloading with the form open (or moving to another Project and back) starts from the same source. */
export type DocSourceRecord = { docId: string; commentId?: string; docTitle?: string; derived: DocDerived }

/** The text of a selection as the person sees it, as literal Markdown: no character of it turns into syntax. */
export function selectionToQuote(selected: string): string {
  const lines = selected
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return quote(literalMarkdown(text))
}

/** The link back to the source: a Doc reference for the page, the page's own address with `comment` for a comment. */
export function sourceLink(source: { workspaceId: string; docId: string; commentId?: string; docTitle: string }): string {
  const label = literalMarkdown(source.docTitle.trim() || source.docId)
  if (source.commentId) return `[${label}](/w/${source.workspaceId}/docs?doc=${source.docId}&comment=${source.commentId})`
  return `[${label}](penfii:doc/${source.docId})`
}

function firstLine(text: string): string {
  const first = text.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).find(Boolean) ?? ''
  return first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1)}…` : first
}

/** From text selected in the page body (plain text as shown). */
export function deriveFromSelection(selected: string, link: string): DocDerived {
  return { title: firstLine(selected), block: [selectionToQuote(selected), link].filter(Boolean).join('\n\n') }
}

/** From a comment's own Markdown: its first line as the title and the whole comment as the quote (files and hidden references left out). */
export async function deriveFromComment(bodyMd: string, link: string): Promise<DocDerived> {
  const prefill = await prefillFromMarkdown(bodyMd)
  return { title: prefill.title, block: [prefill.descriptionMd, link].filter(Boolean).join('\n\n') }
}

type Text = { title: string; descriptionMd: string }

/** Puts the derived part in: the title when it is empty, the block after what was typed. Nothing typed is changed or lost. */
export function withDerived<T extends Text>(form: T, derived: DocDerived): T {
  const title = form.title.trim() === '' ? derived.title : form.title
  const has = derived.block !== '' && form.descriptionMd.includes(derived.block)
  const descriptionMd = has || derived.block === '' ? form.descriptionMd : [form.descriptionMd.trimEnd(), derived.block].filter(Boolean).join('\n\n')
  return { ...form, title, descriptionMd }
}

/** Takes the derived part out again, exactly as it was put in; what was typed stays where it is. */
export function withoutDerived<T extends Text>(form: T, derived: DocDerived): T {
  const title = form.title === derived.title ? '' : form.title
  let descriptionMd = form.descriptionMd
  if (derived.block !== '' && descriptionMd.includes(derived.block)) {
    descriptionMd = descriptionMd.replace(derived.block, '').replace(/\n{3,}/g, '\n\n').trim()
  }
  return { ...form, title, descriptionMd }
}

/** Whether the form still holds any of the derived part (then the server is told where it came from, and checks it again). */
export function holdsDerived(form: Text, derived: DocDerived): boolean {
  return (derived.title !== '' && form.title === derived.title) || (derived.block !== '' && form.descriptionMd.includes(derived.block))
}

export function rememberDocSource(selKey: string, record: DocSourceRecord): void {
  try {
    sessionStorage.setItem(KEY(selKey), JSON.stringify(record))
  } catch {
    // The form simply starts without the derived part.
  }
}

export function recallDocSource(source: DocSource): DocSourceRecord | null {
  try {
    const raw = sessionStorage.getItem(KEY(source.selKey))
    if (!raw) return null
    const record = JSON.parse(raw) as Partial<DocSourceRecord>
    if (record.docId !== source.docId || typeof record.derived?.title !== 'string' || typeof record.derived.block !== 'string') return null
    return { docId: record.docId, commentId: record.commentId, docTitle: record.docTitle, derived: record.derived }
  } catch {
    return null
  }
}

/** Carries what was typed over a change of the target Project (the form of the new Project starts from it). */
const CARRY = (selKey: string) => `penfii.ticketFromDoc.carry.${selKey}`

export function carryTyped(selKey: string, text: Text): void {
  try {
    sessionStorage.setItem(CARRY(selKey), JSON.stringify(text))
  } catch {
    // The new target starts from the source alone.
  }
}

export function readCarried(selKey: string): Text | null {
  try {
    const raw = sessionStorage.getItem(CARRY(selKey))
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<Text>
    return typeof value.title === 'string' && typeof value.descriptionMd === 'string' ? { title: value.title, descriptionMd: value.descriptionMd } : null
  } catch {
    return null
  }
}

export function forgetDocSource(selKey: string): void {
  try {
    sessionStorage.removeItem(KEY(selKey))
    sessionStorage.removeItem(CARRY(selKey))
  } catch {
    // Nothing to forget.
  }
}
