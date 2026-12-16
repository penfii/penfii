import { useI18n } from '../../i18n/I18nProvider'
import { unsentTexts } from '../../app/unsent'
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

/**
 * M53 for a Ticket that can still be read but no longer edited (archived, or the edit right ended): its boxes are gone,
 * so what the person had typed in them is shown here, read-only with Copy. Nothing when nothing was typed.
 */
export function TicketUnsent({ ticketId }: { ticketId: string }) {
  const { t } = useI18n()
  const session = useSession()
  const texts = ticketTexts(ticketId, session.data?.id)
  if (texts.length === 0) return null
  return <AccessEnded title={t('work.panel.unsent.title')} body={t('work.panel.unsent.body')} texts={texts} />
}
