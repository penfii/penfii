/**
 * Edits of the Workflow (a State's name and meaning, a new State) and of a column's WIP limit that are not saved yet. The
 * popover that holds them closes by itself (the window turns, a ticket panel covers the Board, another column's menu
 * opens); the edit is kept here, in memory only, and comes back when it opens again. Nothing is saved for the person. A
 * save, Cancel, losing the right to manage, another account and a reload all forget it.
 */
const drafts = new Map<string, unknown>()
let draftOwner: string | undefined

/** Forgets every kept edit when the signed-in person changes (sign out, another account). */
export function syncDraftOwner(userId: string | undefined) {
  if (userId === draftOwner) return
  drafts.clear()
  draftOwner = userId
}

export function readDraft<T>(key: string): T | undefined {
  return drafts.get(key) as T | undefined
}

/** Keeps `value` under `key`, or forgets it (`undefined`: the field is back to what is saved). */
export function writeDraft(key: string, value: unknown) {
  if (value === undefined) drafts.delete(key)
  else drafts.set(key, value)
}

export function clearProjectDrafts(projectId: string) {
  for (const key of [...drafts.keys()]) if (key.startsWith(`${projectId}:`)) drafts.delete(key)
}

export const draftKey = {
  wip: (projectId: string, stateId: string) => `${projectId}:wip:${stateId}`,
}

