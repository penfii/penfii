import type { DocContent, DocVisibility } from '@penfii/contracts'
import { clearOwnDraft, discardOffered, findDraft, ownDraft, settleOwnDraft, takeDraft, withAdoption, writeOwnDraft } from '../../app/tabDrafts'
import { dropExpiredDrafts, isExpiredDraft } from './draftExpiry'

/**
 * Every new-Doc draft starts with this: `<prefix>:<user>:<workspace>:<tab>`, one per tab (see `tabDrafts`; the sign-out
 * counts them). Without the tab it is the key of v0.7.1, one draft shared by every tab, whose unanswered request has a
 * key of its own. A tab of that version may still be writing those two, so they are never written here, only moved
 * from and removed. The prefix is its own, so that such a tab's sign-out counts these drafts before it removes them.
 */
export const NEW_DOC_DRAFT_PREFIX = 'penfii.doc.newDraft.v1'
const OLD_ATTEMPT_PREFIX = 'penfii.doc.newAttempt.v1'

/**
 * Where the draft was started: the Project and parent page of that moment, and how that parent was shared (PFI-078 #9).
 * Checked again when the draft is resumed. A draft from before the sharing was kept has no `parentVisibility`.
 */
export type NewDocContext = { projectId: string | null; parentId: string | null; parentVisibility?: DocVisibility; detached?: boolean }

/**
 * The request last sent to make the page of the draft, and the key it was sent with. It stays until that request is
 * answered, also across a reload or leaving the draft, so the same save is answered again instead of making a second
 * page. It is stored inside the draft, so the two are never apart. `unverified`: it may belong to a tab that is still
 * open, so the page it made is not changed without asking.
 */
export type NewDocAttempt = { key: string; request: string; unverified?: boolean }

type DraftMetadata = { title: string; context?: NewDocContext; attempt?: NewDocAttempt | null; oldFormat?: boolean }

type NewDocDraft = DraftMetadata & { v: 2; markdown: string; savedAt: number }
type LegacyDraft = DraftMetadata & { v: 1; content: DocContent; savedAt: number }

export const newDocDraftBase = (userId: string, workspaceId: string) => `${NEW_DOC_DRAFT_PREFIX}:${userId}:${workspaceId}`
export const oldNewDocKey = (userId: string, workspaceId: string) => newDocDraftBase(userId, workspaceId)
const oldAttemptKey = (userId: string, workspaceId: string) => `${OLD_ATTEMPT_PREFIX}:${userId}:${workspaceId}`

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function read(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null
  } catch {
    return null
  }
}

function parseAttempt(value: unknown): NewDocAttempt | null {
  const attempt = value as Partial<NewDocAttempt> | null | undefined
  return typeof attempt?.key === 'string' && typeof attempt.request === 'string'
    ? { key: attempt.key, request: attempt.request, ...(attempt.unverified ? { unverified: true } : {}) }
    : null
}

function parse(raw: string | null): NewDocDraft | LegacyDraft | null {
  try {
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<NewDocDraft & { content: DocContent }>
    const context = parsed.context && typeof parsed.context === 'object'
      ? {
          projectId: typeof parsed.context.projectId === 'string' ? parsed.context.projectId : null,
          parentId: typeof parsed.context.parentId === 'string' ? parsed.context.parentId : null,
          ...(typeof parsed.context.parentVisibility === 'string' ? { parentVisibility: parsed.context.parentVisibility } : {}),
          ...(parsed.context.detached === true ? { detached: true } : {}),
        }
      : undefined
    const attempt = parseAttempt(parsed.attempt)
    const meta = {
      title: typeof parsed.title === 'string' ? parsed.title : '',
      ...(context ? { context } : {}),
      ...(attempt ? { attempt } : {}),
      ...(parsed.oldFormat === true ? { oldFormat: true } : {}),
    }
    if (parsed.v === 2 && typeof parsed.markdown === 'string' && typeof parsed.savedAt === 'number') {
      return { ...meta, v: 2, markdown: parsed.markdown, savedAt: parsed.savedAt }
    }
    if (parsed.content?.schema === 'penfii.doc' && Array.isArray(parsed.content.blocks)) {
      return { ...meta, v: 1, content: parsed.content, savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0 }
    }
    return null
  } catch {
    return null
  }
}

/** This tab's own draft. */
export function readNewDocDraft(userId: string, workspaceId: string): NewDocDraft | LegacyDraft | null {
  return parse(ownDraft(newDocDraftBase(userId, workspaceId)))
}

/** Whether this tab holds a draft that is still kept. */
export function hasOwnNewDocDraft(userId: string, workspaceId: string): boolean {
  const raw = ownDraft(newDocDraftBase(userId, workspaceId))
  return raw !== null && parse(raw) !== null && !isExpiredDraft(raw)
}

/** Removes the expired new-Doc drafts under `scope` (PFI-307), with the unanswered request of a v0.7.1 draft. */
export async function dropExpiredNewDocDrafts(scope: string): Promise<void> {
  for (const key of await dropExpiredDrafts(scope)) {
    const [, userId, workspaceId, tab] = key.slice(NEW_DOC_DRAFT_PREFIX.length).split(':')
    if (tab !== undefined || !userId || !workspaceId) continue
    try {
      storage()?.removeItem(oldAttemptKey(userId, workspaceId))
    } catch {
      // A refused storage holds nothing to remove.
    }
  }
}

/** Writes the exact source. An empty, untitled draft has nothing to keep, unless a request is still unanswered. */
export function writeNewDocDraft(userId: string, workspaceId: string, draft: DraftMetadata & { markdown: string }): boolean {
  const base = newDocDraftBase(userId, workspaceId)
  const { attempt, oldFormat, ...rest } = draft
  if (!draft.title.trim() && draft.markdown === '' && !attempt) {
    clearOwnDraft(base)
    return true
  }
  return writeOwnDraft(base, JSON.stringify({ ...rest, ...(attempt ? { attempt } : {}), ...(oldFormat ? { oldFormat } : {}), v: 2, savedAt: Date.now() }))
}

/** The draft to offer: this tab's own, else the newest one left by a closed tab or by the earlier version. */
export type FoundNewDocDraft = {
  draft: NewDocDraft | LegacyDraft
  /** `own`, the id of the closed tab, or `old` for the v0.7.1 keys. */
  from: string
  /** Its stored value, so that only an unchanged one is discarded. */
  raw: string
  /** Drafts left besides it. */
  others: number
}

export async function findNewDocDraft(userId: string, workspaceId: string): Promise<FoundNewDocDraft | null> {
  await dropExpiredNewDocDrafts(newDocDraftBase(userId, workspaceId))
  // The bare key is the earlier version's, read below.
  const found = await findDraft(newDocDraftBase(userId, workspaceId), (raw) => parse(raw)?.savedAt ?? 0, { bare: false })
  const oldRaw = read(oldNewDocKey(userId, workspaceId))
  const old = parse(oldRaw)
  const mine = parse(found.raw)
  const own = readNewDocDraft(userId, workspaceId)
  const rest = found.others + (old ? 1 : 0)
  if (own) return { draft: own, from: 'own', raw: ownDraft(newDocDraftBase(userId, workspaceId)) ?? '', others: rest }
  if (mine && found.tab !== null && (!old || mine.savedAt >= old.savedAt)) return { draft: mine, from: found.tab, raw: found.raw ?? '', others: rest }
  if (old && oldRaw) return { draft: { ...old, oldFormat: true }, from: 'old', raw: oldRaw, others: found.others + (found.raw === null ? 0 : 1) }
  return null
}

/**
 * Moves the v0.7.1 draft and its unanswered request to this tab. It is moved, not copied, although its tab cannot be
 * known to be closed: copies taken by two tabs of this version would become two pages. The one value is written before
 * the old keys are removed, so an interruption leaves two copies with the same request key, never a draft without it.
 */
function takeOld(userId: string, workspaceId: string): Promise<boolean> {
  const draftKey = oldNewDocKey(userId, workspaceId)
  return withAdoption(draftKey, '', () => {
    const raw = read(draftKey)
    const old = parse(raw)
    if (!old || ownDraft(newDocDraftBase(userId, workspaceId)) !== null) return false
    let attempt: NewDocAttempt | null = null
    try {
      attempt = parseAttempt(JSON.parse(read(oldAttemptKey(userId, workspaceId)) ?? 'null'))
    } catch {
      // An unreadable request is no request.
    }
    const moved = { ...old, ...(attempt ? { attempt: { ...attempt, unverified: true } } : {}), oldFormat: true }
    if (!writeOwnDraft(newDocDraftBase(userId, workspaceId), JSON.stringify(moved))) return false
    removeOld(userId, workspaceId, raw)
    return true
  })
}

/** Removes the v0.7.1 keys, unless the draft changed since it was read (its tab is writing). */
function removeOld(userId: string, workspaceId: string, readRaw: string | null): boolean {
  try {
    const local = storage()
    if (local?.getItem(oldNewDocKey(userId, workspaceId)) !== readRaw) return false
    local?.removeItem(oldNewDocKey(userId, workspaceId))
    local?.removeItem(oldAttemptKey(userId, workspaceId))
    return true
  } catch {
    // Left where it is: it is offered again, with the same request key.
    return false
  }
}

/** A copy of a tab that may be open: its request is not this tab's to act on by itself. */
function asCopy(raw: string): string {
  const draft = parse(raw)
  return draft?.attempt ? JSON.stringify({ ...draft, attempt: { ...draft.attempt, unverified: true } }) : raw
}

/** This tab goes on with the offered draft; false when it could not be taken (see `takeDraft`). */
export function takeNewDocDraft(userId: string, workspaceId: string, found: FoundNewDocDraft): Promise<boolean> {
  if (found.from === 'own') return Promise.resolve(true)
  if (found.from === 'old') return takeOld(userId, workspaceId)
  return takeDraft(newDocDraftBase(userId, workspaceId), found.from, { asCopy })
}

/** The person discards the one draft that was offered (see `discardOffered`); false when nothing was removed. */
export async function discardNewDocDraft(userId: string, workspaceId: string, found: Pick<FoundNewDocDraft, 'from' | 'raw'>): Promise<boolean> {
  if (found.from === 'own') {
    clearOwnDraft(newDocDraftBase(userId, workspaceId))
    return true
  }
  // Whether the earlier version's tab is open cannot be known: the confirmed choice stands for an unchanged draft.
  if (found.from === 'old') return await withAdoption(oldNewDocKey(userId, workspaceId), '', () => removeOld(userId, workspaceId, found.raw)) === true
  return discardOffered(newDocDraftBase(userId, workspaceId), found.from, found.raw)
}

/** This tab's draft became a page. */
export function settleNewDocDraft(userId: string, workspaceId: string): void {
  settleOwnDraft(newDocDraftBase(userId, workspaceId))
}

/** A readable fallback while the original block draft stays intact on disk. */
export function legacyDraftText(content: DocContent): string {
  function extract(value: unknown): string {
    if (Array.isArray(value)) return value.map(extract).join('')
    if (!value || typeof value !== 'object') return typeof value === 'string' ? value : ''
    const item = value as {
      text?: string; content?: unknown; children?: unknown[]; rows?: { cells?: unknown[] }[];
      props?: { caption?: string; name?: string }
    }
    if (typeof item.text === 'string') return item.text
    const rows = Array.isArray(item.rows) ? item.rows.map((row) => row?.cells?.map(extract).join(' | ') ?? '').join('\n') : ''
    const children = Array.isArray(item.children) ? item.children.map(extract).join('\n') : ''
    return [extract(item.content) || rows || item.props?.caption || item.props?.name, children].filter(Boolean).join('\n')
  }
  return content.blocks.map(extract).join('\n')
}
