import { useMemo } from 'react'
import { dropKeptEdit, focusKeptEdit, hasKeptEdit, keepEdit, readKeptEdit, settleKeptEdit, settleSentEdit, type KeptEdit } from '../../app/keptEdit'

/** What an edit box does with the text kept for it in this browser (`app/keptEdit`, the store). The same object while `base` is. */
export function useKeptField(base: string | null) {
  return useMemo(() => ({
    /** The key, for `KeptEditOffer`. */
    base,
    keep: (edit: KeptEdit) => keepEdit(base, edit),
    /** Call as the text leaves. The returned function settles that text and no other, also when its box is gone by then. */
    sending: () => {
      // The store's text, not the box's: after "apply my changes" what is kept is still the text from before the merge.
      const sent = readKeptEdit(base)?.text
      return () => { if (sent !== undefined) settleSentEdit(base, sent) }
    },
    /** For a host that knows what it sent: settles that text and no other. */
    settle: (sent: string) => settleSentEdit(base, sent),
    /** What this tab keeps for the box now. */
    read: () => readKeptEdit(base),
    /** The rule of the comment and message boxes: a save drops whatever is kept, also text typed since. */
    saved: () => settleKeptEdit(base),
    discard: () => dropKeptEdit(base),
    held: () => hasKeptEdit(base),
    /** For an Edit control: goes to the offer when there is one, else `open`. */
    edit: (open: () => void) => { if (!focusKeptEdit(base, open)) open() },
  }), [base])
}
