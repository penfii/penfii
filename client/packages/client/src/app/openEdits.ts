import { useEffect } from 'react'

/**
 * Unsaved changes on the screens of this tab that are kept nowhere else: a profile, an Automation rule, a workflow, a
 * ticket description or a comment being changed. What is kept in the browser (Doc edits, new tickets, comments) is
 * counted from there (see `keptDrafts`). A sign-out takes both, so it names both before (M62).
 */
let open = 0

/** Counts one unsaved change of this tab while `active`. */
export function useOpenEdit(active: boolean): void {
  useEffect(() => {
    if (!active) return
    open += 1
    return () => {
      open -= 1
    }
  }, [active])
}

export function hasOpenEdits(): boolean {
  return open > 0
}
