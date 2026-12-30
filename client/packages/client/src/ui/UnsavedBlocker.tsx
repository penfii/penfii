import { useContext, useEffect, useState } from 'react'
import { UNSAFE_DataRouterContext, useBlocker, type Location } from 'react-router'
import { Button, Dialog } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'
import type { MessageKey } from '../i18n/messages'
import { useOpenEdit } from '../app/openEdits'
import { sessionIsOver } from '../app/userBoundary'
import { dropHistory } from './historyParams'

/** The words of the question. The default is the Wiki's; another screen names its own keys. */
export type UnsavedCopy = { title: MessageKey; body: MessageKey; keep: MessageKey; leave: MessageKey; saveAndLeave: MessageKey }

const DOCS_COPY: UnsavedCopy = {
  title: 'docs.edit.discard.title',
  body: 'docs.edit.leave',
  keep: 'docs.edit.keep',
  leave: 'docs.edit.leave.confirm',
  saveAndLeave: 'docs.edit.saveAndLeave',
}

/**
 * (Its dialog keeps clear of the history: it is the answer to a navigation the router is holding, and a Back of its own would be that navigation again.)
 * Asks before the app navigates away from a draft with unsaved changes: a link, a button that
 * navigates, the browser's back and forward, another Wiki page chosen in a tree. (A reload or closing
 * the tab is the browser's own prompt, set by the page.) Mount it only while there is something to lose.
 * It needs a data router and renders nothing without one (a plain test router).
 * React Router asks only the blocker that was registered last, so one is registered only while it has something to lose
 * (or its question is open): a clean box further down the page cannot silence the one with the draft (PFI-258).
 * The safe answer ("keep editing") has the first focus; Esc is that answer.
 */
export function UnsavedBlocker(props: BlockerProps) {
  const router = useContext(UNSAFE_DataRouterContext)
  // A save from the question makes the draft clean before the navigation it holds is let through.
  const [asking, setAsking] = useState(false)
  return router && (props.active || asking) ? <Blocker {...props} onAsking={setAsking} /> : null
}

type BlockerProps = {
  active: boolean
  /** When given, the question offers to save first; it answers whether the save worked, and only then is the navigation let through. */
  onSave?: () => Promise<boolean>
  copy?: UnsavedCopy
  /** Which navigations leave the draft. By default any change of the path or the query does. */
  leaves?: (current: Location, next: Location) => boolean
  /** Runs when the person chooses to leave, just before the navigation goes on (to drop the draft's own uploads). */
  onLeave?: () => void
  /** The look of the leave button: `danger` where leaving discards the text. */
  leaveTone?: 'primary' | 'danger'
  /** The text is also kept in this browser, where a sign-out counts it (see `keptDrafts`): it is not counted twice. */
  kept?: boolean
}

/** A history window opened over the screen is in the address, and leaves nothing under it (PFI-347). */
const pageSearch = (search: string) => {
  const params = new URLSearchParams(search)
  dropHistory(params)
  return params.toString()
}
const changesPage = (current: Location, next: Location) => current.pathname !== next.pathname || pageSearch(current.search) !== pageSearch(next.search)

function Blocker({ active, onSave, copy = DOCS_COPY, leaves = changesPage, onLeave, leaveTone = 'primary', kept = false, onAsking }: BlockerProps & { onAsking: (asking: boolean) => void }) {
  const { t } = useI18n()
  useOpenEdit(active && !kept)
  // After the session ended nothing can be saved, and the draft stays in this browser for the return (SI-13); a sign-out has
  // asked before (M62), and what was written must not stay on the screen after it: no question.
  const blocker = useBlocker(({ currentLocation, nextLocation }) => active && !sessionIsOver() && leaves(currentLocation, nextLocation))
  const held = blocker.state !== 'unblocked'
  useEffect(() => {
    onAsking(held)
    return () => onAsking(false)
  }, [held, onAsking])
  return (
    <Dialog open={blocker.state === 'blocked'} title={t(copy.title)} onClose={() => blocker.reset?.()} closeWithBack={false}>
      <p>{t(copy.body)}</p>
      <div className="dialog-actions">
        {/* Not submit buttons: a guard may sit inside the form it guards, and neither answer saves it. */}
        <Button type="button" variant="ghost" data-autofocus onClick={() => blocker.reset?.()}>{t(copy.keep)}</Button>
        <Button
          type="button"
          variant={onSave ? 'secondary' : leaveTone}
          onClick={() => {
            onLeave?.()
            blocker.proceed?.()
          }}
        >
          {t(copy.leave)}
        </Button>
        {onSave ? (
          <Button
            type="button"
            onClick={() => {
              // A failed save keeps the person here: the page shows the failure and Retry.
              void onSave().then((saved) => { if (saved) blocker.proceed?.(); else blocker.reset?.() })
            }}
          >
            {t(copy.saveAndLeave)}
          </Button>
        ) : null}
      </div>
    </Dialog>
  )
}
