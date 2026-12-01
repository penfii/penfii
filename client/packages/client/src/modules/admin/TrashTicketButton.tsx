import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { Button, useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../queryKeys'
import { holdTicketReadsForTrash, refreshTicket } from '../work/refresh'
import { useAdminAction } from './useAdminAction'

/** "Move to trash" on a Ticket, shown to the Project admin; the Ticket can be restored from Project settings. */
export function TrashTicketButton({ ticketId, ticketKey, projectId, onDone }: { ticketId: string; ticketKey: string; projectId: string; onDone: () => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { perform, busy, error, dialog } = useAdminAction()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const releaseReads = useRef<(() => void) | null>(null)
  useEffect(() => () => releaseReads.current?.(), [])

  async function trash() {
    if (!(await confirm({ title: t('admin.trash.move'), body: t('admin.trash.moveConfirm', { key: ticketKey }), confirmLabel: t('admin.trash.move'), tone: 'primary' }))) return
    if (releaseReads.current) return
    releaseReads.current = holdTicketReadsForTrash(queryClient, ticketId)
    const done = await perform(
      () => api.trashTicket(ticketId),
      async () => {
        // Closing is asynchronous. Release the detail reads when the button actually unmounts.
        onDone()
        await queryClient.invalidateQueries({ queryKey: queryKeys.ticket(ticketId), refetchType: 'none' })
        await queryClient.invalidateQueries({ queryKey: queryKeys.projectBoard(projectId) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.projectTrash(projectId) })
      },
    )
    if (!done) {
      releaseReads.current()
      releaseReads.current = null
      void refreshTicket(queryClient, ticketId, projectId)
    }
  }

  return (
    <>
      <Button variant="ghost" disabled={busy} onClick={() => void trash()}>{t('admin.trash.move')}</Button>
      {error ? <span className="form-error" role="alert">{error}</span> : null}
      {dialog}
      {confirmDialog}
    </>
  )
}
