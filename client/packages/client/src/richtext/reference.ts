import type { RichTextReference } from '@penfii/contracts'
import type { RichTextEnv } from './env'

export type ObjectKind = RichTextReference['attrs']['kind']

/** The mark of a reference the reader can open. A reference they cannot open, or one still being checked, shows none. */
export const REFERENCE_MARK: Record<ObjectKind, string> = { TICKET: '◆', DOC: '▤' }

/**
 * What a Ticket or Doc reference shows to this reader: its current title and where it opens, a pause while that is
 * asked for, or the same neutral state for anything they cannot open (deleted, in the trash, another Workspace, access
 * taken away). Nothing about the target (an old title, its key, its kind, its address) is given in the last two.
 */
export type ReferenceShown =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'ok'; title: string; path: string; archived?: boolean }

/** Where a readable Ticket or Doc opens in the app. */
export function referencePath(workspaceId: string, kind: ObjectKind, id: string, projectId: string | undefined): string | null {
  if (kind === 'DOC') return `/w/${workspaceId}/docs?doc=${encodeURIComponent(id)}`
  if (!projectId) return null
  return `/w/${workspaceId}/projects/${projectId}/work?panel=ticket:${encodeURIComponent(id)}`
}

export function referenceShown(env: RichTextEnv | null, kind: ObjectKind, id: string): ReferenceShown {
  if (!env) return { state: 'unavailable' }
  const answer = env.resolver.want(kind, id)
  if (!answer) return { state: 'loading' }
  const path = answer.available && answer.title ? referencePath(env.workspaceId, kind, id, answer.projectId) : null
  return path && answer.title ? { state: 'ok', title: answer.title, path, archived: answer.archived } : { state: 'unavailable' }
}
