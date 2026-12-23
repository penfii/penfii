import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { decodeDraft, encodeDraft } from '../modules/markdown-editor/draft'
import { clearOwnDraft, dropDraft, findDraft, ownDraft, settleOwnDraft, takeDraft, writeOwnDraft } from './tabDrafts'

/** A comment untouched for this long is not offered again (as for the create-ticket form). */
const KEEP_MS = 14 * 24 * 60 * 60 * 1000

function readable(raw: string | null, now = Date.now()): string | null {
  const decoded = decodeDraft(raw)
  if (decoded.kind !== 'v2') return null
  const at = Date.parse(decoded.draft.savedAt)
  return Number.isFinite(at) && now - at <= KEEP_MS ? decoded.draft.markdown : null
}

function savedAtOf(raw: string): number {
  const decoded = decodeDraft(raw)
  return decoded.kind === 'v2' ? Date.parse(decoded.draft.savedAt) : 0
}

/** Every kept comment starts with this (the sign-out counts them, see `keptDrafts`). */
export const COMMENT_DRAFT_PREFIX = 'penfii.commentDraft.v2'

/** The key of the comment someone is writing on a Ticket or a Doc; null while the person is not known yet. */
export function commentDraftBase(userId: string | undefined, kind: 'ticket' | 'doc', id: string): string | null {
  return userId ? `${COMMENT_DRAFT_PREFIX}:${userId}:${kind}:${id}` : null
}

/** This tab's kept text for `base`, read at once (the access-ended view shows it). */
export function keptDraftText(base: string | null): string | null {
  return base ? readable(ownDraft(base)) : null
}

/**
 * The text of a writing place that must outlive a reload, a closed tab and the end of the session (M52): kept in this
 * browser in the v2 draft format, per person, object and tab (see `tabDrafts`). The tab's own text comes back first;
 * else the newest left by a closed tab. Emptying the box or `clear()` (after posting) removes it; the sign-out
 * boundary removes every `penfii.*` key, so it never reaches the next person.
 */
export function useKeptDraft(base: string | null): [string, (next: string) => void, () => void] {
  const [state, setState] = useState<{ base: string | null; text: string }>(() => ({ base, text: base ? (readable(ownDraft(base)) ?? '') : '' }))
  // Another object: start from what is kept for it. Text typed before the person was known stays and is kept now.
  const carried = state.base === null && state.text.trim() !== '' ? state.text : null
  if (state.base !== base) setState({ base, text: carried ?? (base ? (readable(ownDraft(base)) ?? '') : '') })
  const text = state.base === base ? state.text : (carried ?? '')
  const latest = useRef(text)
  latest.current = text

  useEffect(() => {
    if (!base) return
    // Only text typed before the person was known is written here; a kept draft keeps its own time.
    if (latest.current.trim() !== '' && ownDraft(base) === null) writeOwnDraft(base, encodeDraft(latest.current))
    let live = true
    void findDraft(base, savedAtOf).then(async (found) => {
      if (!live || found.tab === null || found.raw === null) return
      const kept = readable(found.raw)
      // Too old or unreadable: it is not offered, and that tab's key is all that is removed.
      if (kept === null) {
        await dropDraft(base, found.tab, found.raw)
        return
      }
      // Not over anything typed here meanwhile (spaces too: they keep no draft). What is taken is on screen before
      // the next keystroke, which would otherwise replace it.
      await takeDraft(base, found.tab, {
        onlyIf: () => live && latest.current === '',
        onTaken: (raw) => flushSync(() => setState({ base, text: readable(raw) ?? kept })),
      })
    })
    return () => { live = false }
  }, [base])

  const set = useCallback((next: string) => {
    latest.current = next
    setState({ base, text: next })
    if (!base) return
    if (next.trim() === '') clearOwnDraft(base)
    else writeOwnDraft(base, encodeDraft(next))
  }, [base])

  const clear = useCallback(() => {
    setState({ base, text: '' })
    if (base) settleOwnDraft(base)
  }, [base])

  return [text, set, clear]
}
