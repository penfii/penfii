import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { Milestone, Sprint } from '@penfii/contracts'
import { api } from '../../../api'
import { Button, Dialog } from '../../../design/ui'
import { notify } from '../../../design/notices'
import { useI18n } from '../../../i18n/I18nProvider'
import { isAccessRefusal } from '../../../ui/accessRefusal'
import { noAnswer } from '../../../ui/lostAnswer'
import { type Mode } from './shared'
import { type Command, DialogFailure, useDialogCommand, useDoneAfterAll } from './command'
import { workQueries } from '../queries'

export function PlanningDeleteDialog({ kind, item, gone, manage, targets, command, onDone }: {
  kind: Mode
  item: Pick<Sprint | Milestone, 'id' | 'name'>
  /** The plan does not hold it any more. */
  gone: boolean
  manage: boolean
  targets: ReadonlyArray<Pick<Sprint | Milestone, 'id' | 'name' | 'state'>>
  command: Command
  onDone: () => void
}) {
  const { t } = useI18n()
  const [move, setMove] = useState(false)
  const [target, setTarget] = useState('')
  const [reconfirm, setReconfirm] = useState(false)
  const query = useQuery(workQueries.planningDeletePreview(kind, item.id))
  const sprint = kind === 'sprints'
  const foundTarget = targets.find((entry) => entry.id === target)
  const title = t('planning.delete.title', { name: item.name })
  const { send, close, busy, lost, failure, refused } = useDialogCommand(command, title, onDone)
  const chosen = move ? target : ''
  // Where the first press that got no answer sent the Tickets: what is gone then was deleted with that, not with what is chosen now.
  const [first, setFirst] = useState<string | null>(null)
  const other = first !== null && first !== chosen
  const doneText = t(other ? 'planning.delete.doneFirst' : 'planning.delete.done', { name: item.name })
  useDoneAfterAll(lost && gone, doneText, onDone, other)
  // Asking again cannot help when the person may not see it (any more).
  const unreadable = isAccessRefusal(query.error)
  const targetGone = move && target !== '' && !foundTarget
  const blocked = gone ? t(sprint ? 'planning.delete.sprintUnavailable' : 'planning.delete.milestoneUnavailable') : !manage || unreadable ? t('planning.error.refused') : null

  async function confirm() {
    const preview = query.data
    if (!preview || (move && !foundTarget)) return
    setReconfirm(false)
    let changed: 'deleted' | 'over' | 'again' | null = null
    const ok = await send(async () => {
      try {
        await api.deletePlanningItem(kind, item.id, {
          expectedVersion: preview.version,
          expectedLinkedCount: preview.linkedCount,
          ...(move ? { reassignTo: foundTarget?.id } : {}),
        })
      } catch (error) {
        if (isApiError(error) && (error.status === 404 || error.status === 409)) {
          const latest = await query.refetch()
          const over = isApiError(latest.error) && (latest.error.status === 404 || latest.error.status === 409)
          // Not there any more, after a press that got no answer: that press deleted it.
          changed = over ? (lost && error.status === 404 ? 'deleted' : 'over') : 'again'
        }
        if (noAnswer(error)) setFirst((was) => was ?? chosen)
        throw error
      }
    })
    if (ok) {
      notify({ message: t('planning.delete.done', { name: item.name }) })
      close()
    } else if (changed === 'deleted') {
      notify({ message: doneText, sticky: other })
      close()
    } else if (changed === 'over') {
      notify({ message: t('planning.delete.changed') })
      close()
    } else if (changed === 'again') {
      setReconfirm(true)
    }
  }

  return (
    <Dialog open title={title} onClose={onDone}>
      <div className="view-form" aria-busy={busy || query.isFetching}>
        {query.isPending ? <p role="status">{t('loading')}</p> : null}
        {query.isError && !blocked ? <p role="alert">{t('draft.readFailed')} <Button type="button" variant="secondary" onClick={() => void query.refetch()}>{t('query.retry')}</Button></p> : null}
        {query.data ? (
          <>
            <p>{t('planning.delete.count', { count: query.data.linkedCount })}</p>
            {sprint && query.data.linkedCount > 0 ? <p className="field-hint">{t('planning.delete.breakdown', {
              done: query.data.done, canceled: query.data.canceled, unfinished: query.data.unfinished,
            })}</p> : null}
            {query.data.linkedCount > 0 && (targets.length > 0 || move) ? (
              <fieldset disabled={busy}>
                <legend>{t('planning.delete.disposition')}</legend>
                <label><input type="radio" name="planning-delete-disposition" checked={!move} onChange={() => setMove(false)} /> {t(sprint ? 'planning.delete.backlog' : 'planning.delete.unlink')}</label>
                <label><input type="radio" name="planning-delete-disposition" checked={move} onChange={() => setMove(true)} /> {t('planning.delete.reassign')}</label>
                {move ? (
                  <label className="field"><span>{t('planning.delete.target')}</span>
                    <select value={target} onChange={(event) => setTarget(event.target.value)}>
                      <option value="">{t('planning.delete.target')}</option>
                      {targets.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                    </select>
                  </label>
                ) : null}
                {move && sprint && foundTarget?.state === 'ACTIVE' ? <p className="field-hint">{t('planning.delete.activeTarget')}</p> : null}
              </fieldset>
            ) : null}
            {sprint && query.data.linkedCount > 0 && targets.length === 0 && !move ? <p className="field-hint">{t('planning.delete.backlogOnly')}</p> : null}
            <p>{t('planning.delete.irreversible')}</p>
          </>
        ) : null}
        <div className="dialog-actions">
          <DialogFailure text={busy ? null : blocked ?? (targetGone ? t('planning.error.targetGone') : reconfirm ? t('planning.delete.changed') : failure)} />
          <Button type="button" variant="secondary" data-autofocus onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="button" variant="danger" disabled={!query.data || query.isFetching || query.isError || busy || refused || blocked !== null || (move && !foundTarget)} onClick={() => void confirm()}>{t('planning.delete.confirm')}</Button>
        </div>
      </div>
    </Dialog>
  )
}
