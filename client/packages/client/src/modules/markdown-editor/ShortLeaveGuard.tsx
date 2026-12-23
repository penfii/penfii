import { useEffect, useRef } from 'react'
import { UnsavedBlocker, type UnsavedCopy } from '../../ui/UnsavedBlocker'

const SHORT_LEAVE: UnsavedCopy = {
  title: 'mdEditor.shortLeaveTitle',
  body: 'mdEditor.shortLeaveBody',
  keep: 'mdEditor.shortLeaveKeep',
  leave: 'mdEditor.shortLeaveDiscard',
  saveAndLeave: 'mdEditor.shortLeaveDiscard',
}

// What each changed box does when its text is given up. The router asks only one question for all of them, so the answer is for all.
const discards = new Set<() => void>()

/**
 * The existing draft-protection contract for a short field (PFI-106), the one the ticket description and the workflow editor
 * follow: while the text is changed and not saved, a link, Back or another route asks first ("keep editing" is the safe,
 * first-focused answer; "discard" leaves, after `onDiscard`), and a reload or closing the tab gets the browser's own prompt. No text is kept.
 * Mount it with `active` true only while there is typed text to lose.
 */
export function ShortLeaveGuard({ active, onDiscard }: { active: boolean; onDiscard?: () => void }) {
  const latest = useRef(onDiscard)
  useEffect(() => { latest.current = onDiscard })
  useEffect(() => {
    if (!active) return
    const discard = () => latest.current?.()
    discards.add(discard)
    return () => { discards.delete(discard) }
  }, [active])
  useEffect(() => {
    if (!active) return
    const ask = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [active])
  return <UnsavedBlocker active={active} copy={SHORT_LEAVE} leaveTone="danger" onLeave={() => discards.forEach((discard) => discard())} />
}
