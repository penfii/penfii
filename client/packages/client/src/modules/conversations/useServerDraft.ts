import { useEffect, useRef } from 'react'
import { createDraftController, type DraftController, type DraftKind, type DraftNotice } from './draftController'

/**
 * Keeps what is typed in a compose box as the person's Draft on the server (see `createDraftController` for how a Draft
 * is tied to an input session so that a late save cannot bring a sent message back). It loads the stored text only into
 * an empty box, and text typed before `contextId` was known is saved as soon as it is.
 */
export function useServerDraft(
  kind: DraftKind,
  contextId: string | null,
  text: string,
  setText: (update: (current: string) => string) => void,
  onNotice?: (notice: DraftNotice | null) => void,
  owner?: string | null,
): () => string | null {
  const onNoticeRef = useRef(onNotice)
  onNoticeRef.current = onNotice
  const controller = useRef<DraftController | null>(null)
  const setTextRef = useRef(setText)
  setTextRef.current = setText
  const textRef = useRef(text)
  textRef.current = text
  /** The context of the previous setup, to tell a box whose drafts just opened from a switch to another box. */
  const lastContext = useRef<string | null>(null)

  useEffect(() => {
    const openedLate = lastContext.current === null
    lastContext.current = contextId
    if (!contextId) return
    const created = createDraftController({
      kind,
      contextId,
      owner,
      fill: (body) => setTextRef.current((existing) => (existing.trim() === '' ? body : existing)),
      replace: (body) => setTextRef.current(() => body),
      notice: (notice) => onNoticeRef.current?.(notice),
    })
    controller.current = created
    // Drafts open only once the Space has loaded, and a person can type before that. That text is this box's: it is saved now
    // (and keeps a stored Draft from being loaded over it). Not on a switch from another context: until the page empties
    // the box, `text` still holds the text of the box that was left.
    if (openedLate && textRef.current.trim() !== '') created.update(textRef.current)
    return () => {
      // Before the next box is set up (an effect cleanup runs before the next effects): what this box holds is saved.
      created.dispose()
      onNoticeRef.current?.(null)
      if (controller.current === created) controller.current = null
    }
  }, [kind, contextId, owner])

  useEffect(() => {
    controller.current?.update(text)
  }, [text])

  // The input session a message sent now ends (see `DraftController.sendingSession`).
  return () => controller.current?.sendingSession() ?? null
}
