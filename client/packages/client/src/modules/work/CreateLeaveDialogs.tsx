import { useContext, type MutableRefObject } from 'react'
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router'
import { useOpenEdit } from '../../app/openEdits'
import { sessionIsOver } from '../../app/userBoundary'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { CreateLeavingState } from './useCreateLeave'

/** What the form asks before it goes, from inside it or by a navigation. */
export function CreateLeaving({ leaving }: { leaving: CreateLeavingState }) {
  const { confirm, hold } = leaving
  return (
    <>
      <CloseDialog open={confirm !== null} kind={confirm ?? 'files'} count={hold.count} onKeep={leaving.stay} onLeave={leaving.close} />
      <LeaveBlocker active={hold.active} kind={hold.kind} bypass={hold.bypass} count={hold.count} onLeave={(proceed) => leaving.leave(proceed)} />
    </>
  )
}

function CloseDialog({ open, kind, count, onKeep, onLeave }: { open: boolean; kind: 'files' | 'noStorage'; count: number; onKeep: () => void; onLeave: () => void }) {
  const { t } = useI18n()
  return (
    <Dialog open={open} title={kind === 'files' ? t('work.draft.leave.title') : t('work.draft.noStorage.title')} onClose={onKeep} closeWithBack={false}>
      <p>{kind === 'files' ? t('work.draft.leave.body', { count: count }) : t('work.draft.noStorage.body')}</p>
      <div className="dialog-actions">
        <Button type="button" variant="secondary" data-autofocus onClick={onKeep}>{t('work.draft.keep')}</Button>
        <Button type="button" variant="danger" onClick={onLeave}>{t('work.draft.leave.confirm')}</Button>
      </div>
    </Dialog>
  )
}

type LeaveBlockerProps = { active: boolean; kind: 'files' | 'noStorage'; bypass: MutableRefObject<boolean>; count: number; onLeave: (proceed: () => void) => void }

/**
 * Asks before the app navigates away (a link, the browser's Back, another screen) when that would lose something; a close
 * from inside the panel is asked about by the form itself. It needs a data router and renders nothing without one.
 */
function LeaveBlocker(props: LeaveBlockerProps) {
  return useContext(UNSAFE_DataRouterContext) ? <Blocking {...props} /> : null
}

function Blocking({ active, kind, bypass, count, onLeave }: LeaveBlockerProps) {
  useOpenEdit(active)
  const blocker = useBlocker(({ currentLocation, nextLocation }) => active && !bypass.current && !sessionIsOver() && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search))
  return <CloseDialog open={blocker.state === 'blocked'} kind={kind} count={count} onKeep={() => blocker.reset?.()} onLeave={() => onLeave(() => blocker.proceed?.())} />
}
