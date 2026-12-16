import type { RefObject } from 'react'
/** Anything with a synchronous `focus` (the Markdown editor is). */
export type FocusableEditor = { focus: (options?: { immediate?: boolean }) => boolean }

/**
 * Puts the caret in an editor that has just opened (a comment or message box). The focus is synchronous: the editor's
 * own focus waits a frame and could land after the person has moved on. If the editor is not drawn yet, it tries once
 * more on the next frame, but only while the focus is still where it was when the editor opened: a title or a field
 * the person focused in the meantime keeps it, so their typing does not go into this editor. `allowed` can refuse more
 * (an open dialog). Returns the cleanup of the effect that calls it.
 */
export function focusEditorOnOpen(editor: RefObject<FocusableEditor | null>, allowed: () => boolean = () => true): () => void {
  if (!allowed()) return () => {}
  const opener = document.activeElement
  if (editor.current?.focus({ immediate: true })) return () => {}
  const frame = window.requestAnimationFrame(() => {
    const active = document.activeElement
    const untouched = active === opener || active === null || active === document.body
    if (untouched && allowed()) editor.current?.focus({ immediate: true })
  })
  return () => window.cancelAnimationFrame(frame)
}
