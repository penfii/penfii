import { useEffect } from 'react'

/**
 * Text a person typed and has not sent yet, kept in this tab's memory while it is typed and after its box is gone (M53).
 * When access to the object ends, the screen that replaces it shows this text, read-only with a copy button, so nothing
 * typed vanishes with the object. It is never written to storage (Doc and comment drafts have their own stores), it is
 * dropped as soon as the box is emptied, posted or discarded, and the end of a session drops all of it.
 *
 * `scope` names the object (`ticket:<id>`, `conversation:<id>`); `part` names the box within it (`comment`, `description`).
 */
export type UnsentPart = 'title' | 'description' | 'comment' | 'message' | 'reply' | 'body'
export type UnsentText = { scope: string; part: UnsentPart; text: string }

const texts = new Map<string, UnsentText>()

const keyOf = (scope: string, part: UnsentPart) => `${scope}\u0000${part}`

export function noteUnsent(scope: string, part: UnsentPart, text: string | null | undefined): void {
  if (text && text.trim().length > 0) texts.set(keyOf(scope, part), { scope, part, text })
  else texts.delete(keyOf(scope, part))
}

/** The unsent text of one object, or of every object (a whole Workspace ended) when `scope` is null. */
export function unsentTexts(scope: string | null): UnsentText[] {
  return [...texts.values()].filter((entry) => scope === null || entry.scope === scope)
}

export function forgetUnsent(): void {
  texts.clear()
}

/** Keeps `text` noted while it changes. Unmounting keeps it: that is when it is needed. */
export function useUnsent(scope: string | null, part: UnsentPart, text: string | null | undefined): void {
  useEffect(() => {
    if (scope) noteUnsent(scope, part, text)
  }, [scope, part, text])
}
