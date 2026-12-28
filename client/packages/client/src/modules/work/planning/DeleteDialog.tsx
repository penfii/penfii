import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { Milestone, Sprint } from '@penfii/contracts'
import { api } from '../../../api'
import { Button, Dialog } from '../../../design/ui'
import { notify } from '../../../design/notices'
import { useI18n } from '../../../i18n/I18nProvider'
import { type Mode, type Run } from './shared'
import { workQueries } from '../queries'

export function PlanningDeleteDialog({ kind, item, targets, run, onDone }: {
  kind: Mode
  item: Pick<Sprint | Milestone, 'id' | 'name'>
  targets: ReadonlyArray<Pick<Sprint | Milestone, 'id' | 'name' | 'state'>>
  run: Run
  onDone: () => void
}) {
  const { t } = useI18n()
  const [move, setMove] = useState(false)
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)
  const [reconfirm, setReconfirm] = useState(false)
  const query = useQuery(workQueries.planningDeletePreview(kind, item.id))
  const sprint = kind === 'sprints'
  const foundTarget = targets.find((entry) => entry.id === target)

  async function confirm() {
    const preview = query.data
    if (!preview || busy || (move && !foundTarget)) return
    setBusy(true)
    let failure: unknown
    const ok = await run(async () => {
      try {
        await api.deletePlanningItem(kind, item.id, {
          expectedVersion: preview.version,
          expectedLinkedCount: preview.linkedCount,
          ...(move ? { reassignTo: foundTarget?.id } : {}),
        })
      } catch (error) {
        failure = error
        throw error
      }
    })
    if (ok) {
      notify({ message: t('planning.delete.done', { name: item.name }) })
      onDone()
      return
    }
    if (isApiError(failure) && (failure.status === 404 || failure.status === 409)) {
      const latest = await query.refetch()
      if (isApiError(latest.error) && (latest.error.status === 404 || latest.error.status === 409)) {
        notify({ message: t('planning.delete.changed') })
        onDone()
        return
      }
      setReconfirm(true)
    }
    setBusy(false)
  }

  return (
    <Dialog open title={t('planning.delete.title', { name: item.name })} onClose={() => { if (!busy) onDone() }}>
      <div className="view-form" aria-busy={busy || query.isFetching}>
        {query.isPending ? <p role="status">{t('loading')}</p> : null}
        {query.isError ? <p role="alert">{t('planning.error.generic')} <Button type="button" variant="secondary" onClick={() => void query.refetch()}>{t('query.retry')}</Button></p> : null}
        {query.data ? (
          <>
            <p>{t('planning.delete.count', { count: query.data.linkedCount })}</p>
            {sprint && query.data.linkedCount > 0 ? <p className="field-hint">{t('planning.delete.breakdown', {
              done: query.data.done, canceled: query.data.canceled, unfinished: query.data.unfinished,
            })}</p> : null}
            {query.data.linkedCount > 0 && targets.length > 0 ? (
              <fieldset>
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
            {sprint && query.data.linkedCount > 0 && targets.length === 0 ? <p className="field-hint">{t('planning.delete.backlogOnly')}</p> : null}
            <p>{t('planning.delete.irreversible')}</p>
          </>
        ) : null}
        {reconfirm ? <p role="status">{t('planning.delete.changed')}</p> : null}
        <div className="dialog-actions">
          <Button type="button" variant="secondary" data-autofocus disabled={busy} onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="button" variant="danger" disabled={!query.data || query.isFetching || query.isError || busy || (move && !foundTarget)} onClick={() => void confirm()}>{t('planning.delete.confirm')}</Button>
        </div>
      </div>
    </Dialog>
  )
}
