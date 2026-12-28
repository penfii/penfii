import { useEffect, useSyncExternalStore } from 'react'

/**
 * Text a person typed and has not sent yet, kept in this tab's memory while it is typed and after its box is gone (M53).
 * When access to the object ends, the screen that replaces it shows this text, read-only with a copy button, so nothing
 * typed vanishes with the object. It is never written to storage (Doc and comment drafts have their own stores), it is
 * dropped as soon as the box is emptied, posted or discarded, and the end of a session drops all of it.
 *
 * `scope` names the object (`ticket:<id>`, `conversation:<id>`); `part` names the box within it (`comment`, `description`).
 */
export type UnsentPart = 'title' | 'description' | 'comment' | 'message' | 'reply' | 'body' | 'name' | 'status'
export type UnsentText = { scope: string; part: UnsentPart; text: string }

const texts = new Map<string, UnsentText>()

const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const keyOf = (scope: string, part: UnsentPart) => `${scope}\u0000${part}`

export function noteUnsent(scope: string, part: UnsentPart, text: string | null | undefined): void {
  const key = keyOf(scope, part)
  if (text && text.trim().length > 0) {
    if (texts.get(key)?.text === text) return
    texts.set(key, { scope, part, text })
  } else if (!texts.delete(key)) return
  emit()
}

/**
 * A save or send of `sent` succeeded: that text is no longer unsent, also when its box is gone by now. Anything else
 * noted meanwhile (typed ahead) stays.
 */
export function settleUnsent(scope: string, part: UnsentPart, sent: string): void {
  if (texts.get(keyOf(scope, part))?.text.trim() === sent.trim()) noteUnsent(scope, part, null)
}

/**
 * What `read` takes from this store, read again whenever the store changes: a screen that shows unsent text must not wait
 * for something else to draw it again.
 */
export function useStoredTexts<T extends Array<Pick<UnsentText, 'part' | 'text'>>>(read: () => T): T {
  return JSON.parse(useSyncExternalStore(subscribe, () => JSON.stringify(read()))) as T
}

/** The unsent text of one object, or of every object (a whole Workspace ended) when `scope` is null. */
export function unsentTexts(scope: string | null): UnsentText[] {
  return [...texts.values()].filter((entry) => scope === null || entry.scope === scope)
}

/** The unsent text of the objects inside one (a Project's Sprints and Milestones): every scope that starts with `prefix`. */
export function unsentTextsUnder(prefix: string): UnsentText[] {
  return [...texts.values()].filter((entry) => entry.scope.startsWith(prefix))
}

/** Where the changed text of one Sprint goal or Milestone description is noted; an empty `id` is the start of all of a Project's. */
export const planningScope = (projectId: string, id: string) => `planning:${projectId}/${id}`

export function forgetUnsent(): void {
  texts.clear()
  emit()
}

/** Keeps `text` noted while it changes. Unmounting keeps it: that is when it is needed. */
export function useUnsent(scope: string | null, part: UnsentPart, text: string | null | undefined): void {
  useEffect(() => {
    if (scope) noteUnsent(scope, part, text)
  }, [scope, part, text])
}
