import { useRef } from 'react'
import type { Merge } from '../../app/useVersionedDraft'
import { useShortConflict } from './conflict'

/**
 * How two versions of one long text come together for `useVersionedDraft`: the merge of a short text (M63), hidden references carried to the
 * latest revision and overlaps marked for the person to settle. A side that did not touch the text takes the other's.
 */
export function useTextMerge() {
  const conflict = useShortConflict()
  /** Hidden references of the person's text that the last merge could not carry. */
  const dropped = useRef(0)
  const text: Merge<string> = (base, mine, latest) => {
    if (mine === base) return { merged: latest, both: [] }
    if (latest === base) return { merged: mine, both: [] }
    const merged = conflict.reapply(base, mine, latest)
    dropped.current = merged.dropped
    return { merged: merged.text, both: [] }
  }
  return { text, dropped, marked: conflict.marked }
}
