import type { ReactNode } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { unsentTexts, useStoredTexts } from '../../app/unsent'
import { commentDraftBase, keptDraftText } from '../../app/useKeptDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { useSession } from '../identity/useSession'

/**
 * What the person typed in a Ticket and did not send: the title and description held in memory, and the comment, which
 * is also kept in this browser (so it is there after a reload too).
 */
export function ticketTexts(ticketId: string, userId: string | undefined) {
  const texts = unsentTexts(`ticket:${ticketId}`).map((entry) => ({ ...entry, kept: entry.part === 'comment' }))
  const comment = keptDraftText(commentDraftBase(userId, 'ticket', ticketId))
  return comment && !texts.some((entry) => entry.part === 'comment') ? [...texts, { part: 'comment' as const, text: comment, kept: true }] : texts
}

/** `ticketTexts`, followed as it changes. With `commentBox` the comment still has its box, so it is not listed. */
function useTicketTexts(ticketId: string, commentBox = false) {
  const userId = useSession().data?.id
  return useStoredTexts(() => ticketTexts(ticketId, userId).filter((entry) => !(commentBox && entry.part === 'comment')))
}

/**
 * M53 for a Ticket the person may no longer read. The store is followed here, where the text is shown, and not by the
 * panel: every key typed in an open Ticket changes what is noted.
 */
export function TicketEnded({ ticketId, children }: { ticketId: string; children: ReactNode }) {
  const { t } = useI18n()
  const texts = useTicketTexts(ticketId)
  return <AccessEnded title={t('work.panel.notFound')} body={t('work.panel.notFound.next')} texts={texts}>{children}</AccessEnded>
}

/**
 * M53 for a Ticket that can still be read but no longer edited (archived, or the edit right ended): its boxes are gone,
 * so what the person had typed in them is shown here, read-only with Copy. Nothing when nothing was typed.
 */
export function TicketUnsent({ ticketId, commentBox }: { ticketId: string; commentBox?: boolean }) {
  const { t } = useI18n()
  const texts = useTicketTexts(ticketId, commentBox)
  if (texts.length === 0) return null
  return <AccessEnded title={t('work.panel.unsent.title')} body={t('work.panel.unsent.body')} texts={texts} />
}
