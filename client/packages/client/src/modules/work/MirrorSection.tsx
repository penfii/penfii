import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import { Button } from '../../design/ui'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { api } from '../../api'
import { refreshOwn } from '../../data/ownWrites'
import { workQueries } from './queries'
import { noAnswer } from '../../ui/lostAnswer'

/**
 * The Ticket detail's Mirrors: where the Ticket is also shown. The status above is the source's; each placement here
 * is only a column of another Project's Board. Removing one removes only that placement.
 */
export function MirrorSection({ ticketId, workspaceId, sourceStatusName }: { ticketId: string; workspaceId: string; sourceStatusName: string }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState<string | null>(null)
  const list = useQuery(workQueries.mirrors(ticketId))
  const remove = useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) => api.removeTicketMirror(ticketId, id, newIdempotencyKey()),
    onSuccess: async (_, { projectId }) => {
      setConfirming(null)
      await refreshOwn(queryClient, [queryKeys.ticketMirrors(ticketId), queryKeys.projectBoard(projectId)])
    },
    onError: (cause) => notify({ message: t(noAnswer(cause) ? 'lost.done' : 'work.mirror.error.generic') }),
  })
  const items = list.data ?? []
  if (items.length === 0) return null
  return (
    <section className="mirror-section" aria-label={t('work.mirror.section')}>
      <h3>{t('work.mirror.section')}</h3>
      <p className="hint">{t('work.mirror.sourceStatusLine', { status: sourceStatusName })}</p>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <span className="mirror-where">{t('work.mirror.placement', { project: item.project.name, column: item.status.name })}</span>
            <Button type="button" variant="secondary" onClick={() => void navigate(`/w/${workspaceId}/projects/${item.project.id}/work`)}>{t('work.mirror.open')}</Button>
            {item.canRemove ? (
              confirming === item.id ? (
                <span role="group" aria-label={t('work.mirror.removeConfirm')}>
                  <span className="hint">{t('work.mirror.removeConfirm')}</span>
                  <Button type="button" variant="secondary" disabled={remove.isPending} onClick={() => setConfirming(null)}>{t('cancel')}</Button>
                  <Button type="button" variant="primary" disabled={remove.isPending} onClick={() => remove.mutate({ id: item.id, projectId: item.project.id })}>{t('work.mirror.remove')}</Button>
                </span>
              ) : <Button type="button" variant="secondary" onClick={() => setConfirming(item.id)}>{t('work.mirror.remove')}</Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  )
}
