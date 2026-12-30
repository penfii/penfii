import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { api } from '../api'
import { useI18n } from '../i18n/I18nProvider'
import { Composer } from '../modules/conversations'
import { useSession } from '../modules/identity'
import { queryKeys } from '../data/queryKeys'
import { queries } from '../data/queries'
import { OutgoingRow } from '../modules/conversations/OutgoingRow'
import { bodyAsSent, handOver, handOverThisSession, moveOutbound, outboundRead, outboundTarget, pendingDmTarget, typedOn, useOutboundMessage, useUnseenFailure } from '../modules/conversations/useOutboundMessage'
import { useReplaceQuestion } from '../modules/conversations/useReplaceQuestion'
import { forgetSentUploads, moveUploads } from '../modules/files/useFileUploads'
import { isBlankMarkdown } from '../modules/conversations/chatMarkdown'
import { readPeers, startedConversation, type PendingPeer } from '../shell/pendingDm'
import { errorText } from '../ui/errorText'
import { noAnswer } from '../ui/lostAnswer'
import { isOfflineRefusal } from '../app/offlineWrites'
import { NotFoundState } from '../ui/NotFoundState'

export function PendingDmPage() {
  const { workspaceId = '' } = useParams()
  const [params] = useSearchParams()
  // One page per recipient: text, attachments and a send in progress are never the next one's.
  return <PendingDm key={`${workspaceId}/${params.get('users') ?? ''}`} />
}

function PendingDm() {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const [params] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const session = useSession()
  const ids = (params.get('users') ?? '').split(',').filter((id) => id.length > 0)
  const statePeers = (location.state as { peers?: PendingPeer[] } | null)?.peers
  const peers = (statePeers?.length ? statePeers : readPeers(ids)).filter((peer) => ids.includes(peer.id))
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const serverInfo = useQuery(queries.serverInfo())
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const me = session.data?.id ?? ''
  // The same outbox as a conversation's: what is being sent, or failed, stays with these people when the page is left.
  const target = pendingDmTarget(me, workspaceId, [me, ...ids])
  const outbound = useOutboundMessage(target)
  // A send that failed here is in the box again when the page is come back to or loaded anew.
  const failedText = outbound.attempt?.phase === 'failed' ? outbound.attempt.text : null
  const failedRef = useRef(failedText)
  failedRef.current = failedText
  useEffect(() => {
    const failed = failedRef.current
    if (failed !== null) setText((current) => (isBlankMarkdown(current) ? failed : current))
  }, [target])
  const unseen = useUnseenFailure(target, text, outbound.attempt)
  const { confirmReplace, dialog: replaceDialog } = useReplaceQuestion()
  const here = useRef(true)
  // The box as it is now, for when this page gives way to the conversation.
  const typed = useRef(text)
  typed.current = text
  useEffect(() => {
    here.current = true
    return () => { here.current = false }
  }, [])

  const phase = outbound.attempt?.phase
  const started = session.data && ids.length > 0 ? startedConversation(space.data?.dms ?? [], [me, ...ids]) : undefined
  useEffect(() => {
    if (!started || phase === 'sending') return
    const to = outboundTarget(me, workspaceId, started.conversationId, null)
    moveOutbound(target, to)
    moveUploads(target, to)
    if (!isBlankMarkdown(typed.current)) handOver(to, typed.current)
  }, [started, phase, me, workspaceId, target])

  const reading = outbound.reading
  const refetchSpace = space.refetch
  // The people on the page as it is now: an answer for others, or after the page has gone, is not applied.
  const at = useRef(target)
  at.current = target
  useEffect(() => {
    if (!reading) return
    void refetchSpace().then(({ data }) => {
      if (!here.current || at.current !== target) return
      if (!(data && startedConversation(data.dms, [me, ...ids]))) outboundRead(target)
    })
  }, [reading, target, refetchSpace]) // eslint-disable-line react-hooks/exhaustive-deps -- the people are the target

  if (session.isPending) return <p className="hint">{t('loading')}</p>
  if (!session.data || ids.length === 0) return <NotFoundState />
  const names = { [me]: session.data.displayName }
  if (started) return <Navigate to={`/w/${workspaceId}/c/${started.conversationId}`} replace />

  const title = peers.map((peer) => peer.displayName).join(', ') || t('dm.short')
  const maxBytes = serverInfo.data ? serverInfo.data.limits.messageBodyMaxBytes : undefined

  /** Without files of its own this is "Send again" on the failed row. */
  async function send(fileIds?: string[]): Promise<boolean> {
    if (!session.data || outbound.attempt?.phase === 'sending' || outbound.held) return false
    // As in a conversation: the row's button sends what the row shows, and leaves a box that holds something else.
    const again = fileIds === undefined
    if (again && outbound.attempt?.phase !== 'failed') return false
    const textAtSend = outbound.attempt?.phase === 'failed' && (again || isBlankMarkdown(text)) ? outbound.attempt.text : text
    const fromBox = !again || bodyAsSent(text) === bodyAsSent(textAtSend)
    const kept = again ? null : outbound.sameAsArrived(text)
    const extras = kept ?? { fileIds: fileIds ?? outbound.extras?.fileIds ?? [], replyToId: null }
    if (isBlankMarkdown(textAtSend) && extras.fileIds.length === 0) return false
    if (!again && unseen(textAtSend)) {
      if (!(await confirmReplace(outbound.attempt?.text ?? ''))) return false
      if (!here.current) return false
    }
    if (!again && textAtSend !== text) setText(textAtSend)
    setError(null)
    const handOverAfter = handOverThisSession()
    const sending = outbound.submit(textAtSend, extras, async (idempotencyKey) => {
      try {
        const dm = await api.createDm(workspaceId, { userIds: [me, ...ids] })
        await api.sendMessage(
          dm.conversationId,
          { bodyMd: bodyAsSent(textAtSend), threadRootId: null, replyToId: null, fileIds: extras.fileIds },
          idempotencyKey,
        )
        forgetSentUploads(extras.fileIds)
        if (fromBox) setText((current) => typedOn(current, textAtSend))
        const left = fromBox ? typedOn(typed.current, textAtSend) : typed.current
        if (!isBlankMarkdown(left) && bodyAsSent(left) !== bodyAsSent(textAtSend)) handOverAfter(outboundTarget(me, workspaceId, dm.conversationId, null), left)
        await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
        // The person has gone to someone else meanwhile: they stay there.
        if (here.current) void navigate(`/w/${workspaceId}/c/${dm.conversationId}`, { replace: true })
      } catch (caught) {
        if (!isOfflineRefusal(caught)) setError(noAnswer(caught) ? t('message.lost') : errorText(caught, t('message.failed')))
        throw caught
      }
    })
    return kept ? sending.then(() => false) : sending
  }

  return (
    <div className="conversation-frame">
      {replaceDialog}
      <header className="context-bar">
        <div>
          <h1>{title}</h1>
          <p>{t('dm.pending')}</p>
        </div>
      </header>
      <div className="conversation no-thread">
        <div className="column">
          <section className="transcript">
            <div className="scroller">
              <p className="hint">{t('timeline.empty')}</p>
              {outbound.attempt ? <OutgoingRow attempt={outbound.attempt} userId={me} names={names} onRetry={() => void send()} /> : null}
            </div>
          </section>
          {error ? <p className="form-error" role="alert">{error}</p> : null}
          <Composer
            value={text}
            onChange={setText}
            workspaceId={workspaceId}
            onSend={send}
            key={target}
            keepAs={target}
            offline={outbound.attempt?.offline === true}
            messageBodyMaxBytes={maxBytes}
            busy={outbound.attempt?.phase === 'sending'}
            label={t('composer.placeholder')}
            focusToken="pending"
          />
        </div>
      </div>
    </div>
  )
}
