import type { HierarchyKind } from '@penfii/contracts'
import { clearOwnDraft, discardOffered, dropDraft, findDraft, ownDraft, settleOwnDraft, takeDraft, writeOwnDraft } from '../../app/tabDrafts'
import { decodeDraft, encodeDraft } from '../markdown-editor/draft'
import { literalMarkdown } from './literalMarkdown'
import { TEMPLATE_FIELDS, type TemplateField } from './templateFields'

/**
 * The unsent "create ticket" form, kept in this browser so closing the panel (Esc, back, a reload) does not lose
 * it. It never goes to the server and never holds files: an upload is deleted when its form goes away, so only the
 * fact that there were attachments is kept (`hadAttachments`).
 *
 * The same key holds the v2 Markdown draft and the fields of the form. Legacy rich text is converted by the server.
 *
 * One draft per person, Workspace, Project and origin (a chat message, a parent Ticket, or the Project itself), and per tab
 * (M52, PR-M6): two tabs writing the same form keep two drafts, so one tab never replaces the other's text. A tab goes on with
 * its own draft (it survives a reload of that tab); a new tab starts empty and is offered the newest draft of a closed tab,
 * which it takes only when asked (`findOtherTicketDraft`). The key given to these functions is the base; the tab is added by
 * `tabDrafts`.
 * The sign-out boundary clears every `penfii.*` key, so a draft never reaches the next person on this browser.
 */
export const TICKET_DRAFT_PREFIX = 'penfii.ticketDraft.v1'
const PREFIX = TICKET_DRAFT_PREFIX

/** A draft untouched for this long is dropped when the form is opened. */
export const DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000

export type TicketDraft = {
  title: string
  descriptionMd: string
  legacy?: { from: 'doc_v1' | 'richtext_v1'; value: unknown }
  kind: HierarchyKind
  parentId: string | null
  channelId: string | null
  assigneeId: string | null
  priority: string | null
  dueOn: string | null
  typeId: string | null
  labelIds: string[]
  estimate: string
  /** The ticket template the form was started from (PFI-150), and which fields it filled and which the person edited. */
  templateId: string | null
  templateName: string | null
  templateFilled: TemplateField[]
  templateTouched: TemplateField[]
  hadAttachments: boolean
  /** Epoch milliseconds of the last edit. */
  updatedAt: number
}

export type DraftOrigin = { messageId?: string; docSelKey?: string; parentId?: string }

export function draftOrigin(origin: DraftOrigin): string {
  if (origin.messageId) return `chat:${origin.messageId}`
  if (origin.docSelKey) return `doc:${origin.docSelKey}`
  if (origin.parentId) return `parent:${origin.parentId}`
  return 'project'
}

export function ticketDraftKey(userId: string, workspaceId: string, projectId: string, origin: DraftOrigin): string {
  return `${PREFIX}:${userId}:${workspaceId}:${projectId}:${draftOrigin(origin)}`
}

const KINDS: readonly string[] = ['EPIC', 'TASK', 'SUBTASK']
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const nullable = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const fields = (value: unknown): TemplateField[] => (Array.isArray(value) ? value.filter((item): item is TemplateField => TEMPLATE_FIELDS.includes(item as TemplateField)) : [])

/** A stored draft; null when it cannot be read. */
export function parseTicketDraft(raw: string): TicketDraft | null {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
    const decoded = decodeDraft(raw)
    const updatedAt = decoded.kind === 'v2' ? Date.parse(decoded.draft.savedAt) : data.updatedAt
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null
    const legacy = decoded.kind === 'v1' ? (data.descriptionDoc ? {
      from: 'doc_v1' as const, value: data.descriptionDoc,
    } : {
      from: 'richtext_v1' as const,
      value: { type: 'doc', content: [{ type: 'paragraph', content: data.description ? [{ type: 'text', text: text(data.description) }] : [] }] },
    }) : undefined
    return {
      title: text(data.title),
      descriptionMd: decoded.kind === 'v2' ? decoded.draft.markdown : literalMarkdown(text(data.description)),
      legacy,
      kind: KINDS.includes(text(data.kind)) ? (data.kind as HierarchyKind) : 'TASK',
      parentId: nullable(data.parentId),
      channelId: nullable(data.channelId),
      assigneeId: nullable(data.assigneeId),
      priority: nullable(data.priority),
      dueOn: nullable(data.dueOn),
      typeId: nullable(data.typeId),
      labelIds: Array.isArray(data.labelIds) ? data.labelIds.filter((id): id is string => typeof id === 'string') : [],
      estimate: text(data.estimate),
      templateId: nullable(data.templateId),
      templateName: nullable(data.templateName),
      templateFilled: fields(data.templateFilled),
      templateTouched: fields(data.templateTouched),
      hadAttachments: data.hadAttachments === true,
      updatedAt,
    }
  } catch {
    return null
  }
}

/** Parses a stored draft and drops it when it is older than 14 days; null for none, damaged or too old. */
function usable(raw: string | null, now: number): TicketDraft | null {
  if (!raw) return null
  const draft = parseTicketDraft(raw)
  if (!draft || now - draft.updatedAt > DRAFT_TTL_MS || draft.updatedAt > now + DRAFT_TTL_MS) return null
  return draft
}

/** This tab's kept draft, or null when there is none, it is unreadable or it is older than 14 days (then it is removed). */
export function readTicketDraft(key: string, now = Date.now()): TicketDraft | null {
  const raw = ownDraft(key)
  if (raw === null) return null
  const draft = usable(raw, now)
  if (!draft) clearOwnDraft(key)
  return draft
}

/** Returns whether storage took the write. */
export function writeTicketDraft(key: string, draft: TicketDraft): boolean {
  try {
    const { descriptionMd, legacy, updatedAt, ...fields } = draft
    if (legacy) return false
    return writeOwnDraft(key, JSON.stringify({ ...fields, ...JSON.parse(encodeDraft(descriptionMd, new Date(updatedAt))) }))
  } catch {
    return false
  }
}

/** The form was created. */
export function settleTicketDraft(key: string): void {
  settleOwnDraft(key)
}

/** The person discarded this tab's draft, or the form is back at its start. */
export function clearTicketDraft(key: string): void {
  clearOwnDraft(key)
}

/** A draft that a closed tab left, for a tab that has none of its own to offer (never taken without being asked). */
export type OtherTicketDraft = { draft: TicketDraft; tab: string; raw: string; others: number }

export async function findOtherTicketDraft(key: string, now = Date.now()): Promise<OtherTicketDraft | null> {
  const found = await findDraft(key, (raw) => usable(raw, now)?.updatedAt ?? 0)
  if (found.raw === null || found.tab === null) return null
  const draft = usable(found.raw, now)
  if (!draft) {
    await dropDraft(key, found.tab, found.raw)
    return null
  }
  return { draft, tab: found.tab, raw: found.raw, others: found.others }
}

/** This tab goes on with that draft: from now on it is this tab's own. False when it could not be taken. */
export function takeTicketDraft(key: string, tab: string, when: { onlyIf?: () => boolean; onTaken?: (raw: string) => void } = {}): Promise<boolean> {
  return takeDraft(key, tab, when)
}

/** The person discards the draft that was offered (it may be another, closed tab's; see `discardOffered`). */
export function discardTicketDraft(key: string, tab: string, raw: string): Promise<boolean> {
  return discardOffered(key, tab, raw)
}

/** What the form may be restored with: ids that still exist where the form is opened. */
export type DraftValid = {
  labelIds: ReadonlySet<string>
  memberIds: ReadonlySet<string>
  typeIds: ReadonlySet<string>
  ticketIds: ReadonlySet<string>
  channelIds: ReadonlySet<string>
}

/** The draft without values that no longer exist (a deleted label, a removed assignee, a gone parent or channel). */
export function restorable(draft: TicketDraft, valid: DraftValid): { draft: TicketDraft; dropped: boolean } {
  let dropped = false
  const keep = (id: string | null, ids: ReadonlySet<string>): string | null => {
    if (id === null || ids.has(id)) return id
    dropped = true
    return null
  }
  const labelIds = draft.labelIds.filter((id) => {
    if (valid.labelIds.has(id)) return true
    dropped = true
    return false
  })
  return {
    dropped,
    draft: {
      ...draft,
      parentId: keep(draft.parentId, valid.ticketIds),
      channelId: keep(draft.channelId, valid.channelIds),
      assigneeId: keep(draft.assigneeId, valid.memberIds),
      typeId: keep(draft.typeId, valid.typeIds),
      labelIds,
    },
  }
}
