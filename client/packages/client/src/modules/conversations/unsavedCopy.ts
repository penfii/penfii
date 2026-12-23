import { clearOwnDraft, ownDraft, writeOwnDraft } from '../../app/tabDrafts'
import type { DraftKind } from './draftController'

/**
 * The copy this tab keeps of chat text that the server does not hold yet (PFI-258), so a reload before the save works
 * does not lose it. It is a per-tab draft like the others (`tabDrafts`): per person, and removed with the rest of the
 * person's state at a sign-out or when another person signs in. `generation` and `version` are what the next save of it
 * would name, so the server can say whether that input session is over. `sending`: the text was being sent when this
 * was written, the one case in which a session found over means the text must not come back.
 */
export type UnsavedCopy = { generation: string; version: number | null; body: string; sending?: boolean }

export const unsavedKey = (userId: string, kind: DraftKind, contextId: string) => `penfii.unsentChat.v1:${userId}:${kind}:${contextId}`

export function readUnsaved(key: string): UnsavedCopy | null {
  try {
    const copy = JSON.parse(ownDraft(key) ?? 'null') as UnsavedCopy | null
    return copy && typeof copy.generation === 'string' && typeof copy.body === 'string' ? copy : null
  } catch {
    return null
  }
}

export function writeUnsaved(key: string, copy: UnsavedCopy): void {
  writeOwnDraft(key, JSON.stringify(copy))
}

export function clearUnsaved(key: string): void {
  clearOwnDraft(key)
}
