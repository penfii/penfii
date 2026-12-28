import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { EmptyState } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { unsentTexts, useStoredTexts } from '../../app/unsent'
import { AccessEnded } from '../../ui/AccessEnded'
import { MessageUnavailable } from './MessageUnavailable'
import { readUnsaved, unsavedKey } from './unsavedCopy'
import { useOutboundUnsent } from './useOutboundMessage'
import { conversationQueries } from './queries'

/**
 * A conversation that cannot be opened: it was deleted, the person lost it, or it never was. The server says the same for
 * all three (and for a private channel the person is not in), so the page says no more than that and shows the way back:
 * to the Project's chat when the conversation was opened from a Project the person can still open, else to Chat.
 */
export function ConversationUnavailable({ workspaceId, projectId, conversationId, forMessage = false }: { workspaceId: string; projectId?: string; conversationId?: string; forMessage?: boolean }) {
  // Opened by a link to one message, it says nothing of why (PFI-158): the same screen for every reason.
  if (forMessage) return <MessageUnavailable chatHref={`/w/${workspaceId}/chat`} />
  return <ConversationClosed workspaceId={workspaceId} projectId={projectId} conversationId={conversationId} />
}

function ConversationClosed({ workspaceId, projectId, conversationId }: { workspaceId: string; projectId?: string; conversationId?: string }) {
  const { t } = useI18n()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  // The Project's chat only while the Space says the person can open the Project: a return target that is itself closed would
  // be another dead end.
  const project = projectId ? space.data?.projects.find((item) => item.id === projectId) : undefined
  const toProject = project !== undefined && project.participating !== false
  const back = (
    <Link className="btn btn-secondary" to={toProject ? `/w/${workspaceId}/projects/${project.id}/chat` : `/w/${workspaceId}/chat`}>
      {toProject ? t('conversation.unavailable.toProjectChat') : t('conversation.unavailable.toChat')}
    </Link>
  )
  // M53: a message being typed when the person lost the conversation stays readable and copyable. After a reload it is no
  // longer in memory; the person's own draft is on the server, which gives it back as text alone (nothing of the channel).
  const sending = useOutboundUnsent(workspaceId, conversationId ?? '')
  const noted = useStoredTexts(() => unsentTexts(`conversation:${conversationId ?? ''}`))
  const inMemory = conversationId ? [...sending, ...noted] : []
  // Text no save of which worked (PFI-258) is newer than anything the server holds: the tab's own copy comes first.
  const me = useQuery(queries.me()).data?.id
  const copy = me && conversationId ? readUnsaved(unsavedKey(me, 'CHANNEL_COMPOSE', conversationId))?.body : undefined
  const kept = useQuery({ ...conversationQueries.keptComposerText(conversationId ?? ''), enabled: conversationId !== undefined && inMemory.length === 0 && !copy })
  const text = copy ?? kept.data
  const texts = inMemory.length > 0 ? inMemory : text ? [{ part: 'message' as const, text, kept: copy !== undefined }] : []
  if (texts.length > 0) {
    return (
      <div className="page-scroll" data-state="conversation-unavailable">
        <AccessEnded title={t('conversation.unavailable.title')} body={t('conversation.unavailable.body')} texts={texts}>{back}</AccessEnded>
      </div>
    )
  }
  return (
    <div className="page-scroll" data-state="conversation-unavailable">
      <EmptyState title={t('conversation.unavailable.title')} body={t('conversation.unavailable.body')}>{back}</EmptyState>
    </div>
  )
}

/** A thread that cannot be opened while its conversation can: the way back is the conversation, with the thread closed. */
export function ThreadUnavailable({ conversationHref }: { conversationHref: string }) {
  const { t } = useI18n()
  return (
    <div className="thread-unavailable" data-state="thread-unavailable">
      <EmptyState title={t('thread.unavailable.title')} body={t('thread.unavailable.body')}>
        <Link className="btn btn-secondary" to={conversationHref}>{t('thread.unavailable.back')}</Link>
      </EmptyState>
    </div>
  )
}
