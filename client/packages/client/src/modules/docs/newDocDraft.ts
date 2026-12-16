import type { DocContent, DocVisibility } from '@penfii/contracts'

/** One unsaved new document per person and workspace. It never goes to the server. */
export const NEW_DOC_DRAFT_PREFIX = 'penfii.doc.newDraft.v1'
const PREFIX = NEW_DOC_DRAFT_PREFIX

/**
 * Where the draft was started: the Project and parent page of that moment, and how that parent was shared (PFI-078 #9).
 * Checked again when the draft is resumed. A draft from before the sharing was kept has no `parentVisibility`.
 */
export type NewDocContext = { projectId: string | null; parentId: string | null; parentVisibility?: DocVisibility }

type DraftMetadata = { title: string; context?: NewDocContext }

type NewDocDraft = DraftMetadata & { v: 2; markdown: string; savedAt: number }
type LegacyDraft = DraftMetadata & { v: 1; content: DocContent }

export function newDocDraftKey(userId: string, workspaceId: string): string {
  return `${PREFIX}:${userId}:${workspaceId}`
}

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function readNewDocDraft(userId: string, workspaceId: string): NewDocDraft | LegacyDraft | null {
  try {
    const raw = storage()?.getItem(newDocDraftKey(userId, workspaceId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<NewDocDraft & { content: DocContent }>
    const context = parsed.context && typeof parsed.context === 'object'
      ? {
          projectId: typeof parsed.context.projectId === 'string' ? parsed.context.projectId : null,
          parentId: typeof parsed.context.parentId === 'string' ? parsed.context.parentId : null,
          ...(typeof parsed.context.parentVisibility === 'string' ? { parentVisibility: parsed.context.parentVisibility } : {}),
        }
      : undefined
    const meta = { title: typeof parsed.title === 'string' ? parsed.title : '', ...(context ? { context } : {}) }
    if (parsed.v === 2 && typeof parsed.markdown === 'string' && typeof parsed.savedAt === 'number') {
      return { ...meta, v: 2, markdown: parsed.markdown, savedAt: parsed.savedAt }
    }
    if (parsed.content?.schema === 'penfii.doc' && Array.isArray(parsed.content.blocks)) {
      return { ...meta, v: 1, content: parsed.content }
    }
    return null
  } catch {
    return null
  }
}

/** Writes the exact source. An empty, untitled draft has nothing to keep. */
export function writeNewDocDraft(userId: string, workspaceId: string, draft: DraftMetadata & { markdown: string }): boolean {
  const store = storage()
  if (!store) return false
  const key = newDocDraftKey(userId, workspaceId)
  try {
    if (!draft.title.trim() && draft.markdown === '') store.removeItem(key)
    else store.setItem(key, JSON.stringify({ ...draft, v: 2, savedAt: Date.now() }))
    return true
  } catch {
    return false
  }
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

export function clearNewDocDraft(userId: string, workspaceId: string): void {
  try {
    storage()?.removeItem(newDocDraftKey(userId, workspaceId))
  } catch {
    // A private window can refuse storage. Leaving the key is the same as having none.
  }
}

/**
 * The request last sent to make the page of the draft, and the key it was sent with. It stays until that request is
 * answered, also across a reload or leaving the draft, so the same save is answered again instead of making a second
 * page. Like the draft it is kept per person and workspace, and never leaves this browser except as that header.
 */
export type NewDocAttempt = { key: string; request: string }

const ATTEMPT_PREFIX = 'penfii.doc.newAttempt.v1'
const attemptKey = (userId: string, workspaceId: string) => `${ATTEMPT_PREFIX}:${userId}:${workspaceId}`

export function readNewDocAttempt(userId: string, workspaceId: string): NewDocAttempt | null {
  try {
    const raw = storage()?.getItem(attemptKey(userId, workspaceId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<NewDocAttempt>
    return typeof parsed.key === 'string' && typeof parsed.request === 'string' ? { key: parsed.key, request: parsed.request } : null
  } catch {
    return null
  }
}

export function writeNewDocAttempt(userId: string, workspaceId: string, attempt: NewDocAttempt): void {
  try {
    storage()?.setItem(attemptKey(userId, workspaceId), JSON.stringify(attempt))
  } catch {
    // Without storage the attempt is only kept while this screen is open.
  }
}

export function clearNewDocAttempt(userId: string, workspaceId: string): void {
  try {
    storage()?.removeItem(attemptKey(userId, workspaceId))
  } catch {
    // See clearNewDocDraft.
  }
}
