import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { JoinGuideContact, ProjectJoinGuide } from '@penfii/contracts'
import { api } from '../../api'
import { Avatar, Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { queryKeys } from '../../queryKeys'
import { useSession } from '../identity'
import './lifecycle.css'

/** What a DM opened from the guide asks the conversation to put in its composer (never sent by itself). */
export type DmPrefill = { prefill?: string }

/** The people to ask about a Project the person cannot enter: the Workspace's owners and admins, read when the guide opens. */
export function useJoinGuide(projectId: string, enabled = true) {
  return useQuery({ ...queries.projectJoinGuide(projectId), enabled: enabled && projectId.length > 0 })
}

/** The guide has no answer for a Project that is gone, in the trash or one the person now takes part in: the usual "not found". */
export const joinGuideIsGone = (error: unknown): boolean => isApiError(error) && (error.status === 404 || error.status === 403)

type Failure = { userId: string; kind: 'open' | 'unavailable' } | null

/**
 * Opens the DM with a contact and leaves the sentence for the person to send: "I would like to ask how to join …". The
 * DM is the one that exists (or is made the usual way); a draft already written there is kept and nothing is added to it.
 * Nothing is sent and no access changes. A contact who was deactivated meanwhile says so and the list is read again.
 */
function useMessageContact(workspaceId: string, projectId: string, projectName: string) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const session = useSession()
  const [pending, setPending] = useState<string | null>(null)
  const [failure, setFailure] = useState<Failure>(null)
  const message = async (contact: JoinGuideContact) => {
    if (pending) return
    setPending(contact.userId)
    setFailure(null)
    try {
      // The signed-in person is known app-wide; if it is not yet, it is read now rather than a press doing nothing.
      const me = session.data?.id ?? (await queryClient.fetchQuery(queries.me())).id
      const space = await queryClient.fetchQuery({ ...queries.space(workspaceId), staleTime: 0 })
      const wanted = [me, contact.userId].sort().join(',')
      const existing = space.dms.find((dm) => [...dm.memberIds].sort().join(',') === wanted)
      const dm = existing ?? (await api.createDm(workspaceId, { userIds: [me, contact.userId] }))
      let prefill: string | undefined = t('guide.prefill', { project: projectName })
      if (existing) {
        // A draft in progress is the person's: the sentence is not put over it or beside it.
        const draft = await api.getDraft('CHANNEL_COMPOSE', dm.conversationId).catch(() => null)
        if (draft && draft.payload.body.trim() !== '') prefill = undefined
      } else {
        await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
      }
      const state: DmPrefill = prefill ? { prefill } : {}
      void navigate(`/w/${workspaceId}/c/${dm.conversationId}`, { state })
    } catch (caught) {
      const refused = isApiError(caught) && caught.status >= 400 && caught.status < 500
      setFailure({ userId: contact.userId, kind: refused ? 'unavailable' : 'open' })
      // The person may have been deactivated meanwhile: read the list again.
      if (refused) await queryClient.invalidateQueries({ queryKey: queryKeys.projectJoinGuide(projectId) })
    } finally {
      setPending(null)
    }
  }
  return { message, pending, failure, retry: () => setFailure(null) }
}

/** The contacts of a guide, each with "Send a message"; shared by the access screen and the list card's popover. */
export function JoinGuideContacts({ workspaceId, projectId, projectName, guide }: { workspaceId: string; projectId: string; projectName: string; guide: ProjectJoinGuide }) {
  const { t } = useI18n()
  const { message, pending, failure } = useMessageContact(workspaceId, projectId, projectName)
  const heading = useId()
  if (guide.contacts.length === 0) return <p className="hint">{t('guide.noContact')}</p>
  return (
    <section className="life-guide" aria-labelledby={heading}>
      <h3 id={heading}>{t('guide.admins')}</h3>
      <ul className="life-guide-list">
        {guide.contacts.map((contact) => (
          <li key={contact.userId} className="life-guide-row">
            <span className="life-guide-person">
              <Avatar name={contact.displayName} userId={contact.userId} hasAvatar={contact.hasAvatar} />
              <span>
                <strong>{contact.displayName}</strong>
                <small>{t(`guide.role.${contact.role}`)}</small>
              </span>
            </span>
            <Button type="button" variant="secondary" disabled={pending !== null} aria-label={t('guide.messageTo', { name: contact.displayName })} onClick={() => void message(contact)}>
              {pending === contact.userId ? t('guide.opening') : t('guide.message')}
            </Button>
            {failure?.userId === contact.userId ? (
              <p className="board-error" role="alert">
                {failure.kind === 'unavailable' ? t('guide.unavailable') : t('guide.dmFailed')}
                {failure.kind === 'open' ? <>{' '}<Button type="button" variant="ghost" onClick={() => void message(contact)}>{t('guide.retry')}</Button></> : null}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** A guide that is loading, failed (with a retry) or ready: the same in the screen and the popover. */
export function JoinGuideBody({ workspaceId, projectId, projectName, enabled = true }: { workspaceId: string; projectId: string; projectName: string; enabled?: boolean }) {
  const { t } = useI18n()
  const guide = useJoinGuide(projectId, enabled)
  if (guide.isPending) return <p className="hint" role="status">{t('guide.loading')}</p>
  if (guide.isError || !guide.data) {
    return (
      <p className="board-error" role="alert">
        {t('guide.loadError')} <Button type="button" variant="secondary" onClick={() => void guide.refetch()}>{t('guide.retry')}</Button>
      </p>
    )
  }
  return <JoinGuideContacts workspaceId={workspaceId} projectId={projectId} projectName={projectName} guide={guide.data} />
}

/**
 * The list card's "How to ask to join" button and its popover (a bottom sheet on a phone): the same content as the access
 * screen, read only when the button is pressed. Esc, a press outside or the close button closes it and the focus goes back
 * to the button.
 */
export function JoinGuidePopover({ workspaceId, projectId, projectName }: { workspaceId: string; projectId: string; projectName: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      button.current?.focus()
    }
    const onPress = (event: PointerEvent) => {
      if (root.current && event.target instanceof Node && !root.current.contains(event.target)) setOpen(false)
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onPress, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onPress, true)
    }
  }, [open])
  return (
    <span ref={root} className="life-guide-anchor">
      <button ref={button} type="button" className="btn btn-secondary" aria-expanded={open} aria-controls={open ? panelId : undefined} aria-haspopup="dialog" onClick={() => setOpen((value) => !value)}>
        {t('guide.howTo')}
      </button>
      {open ? (
        <div id={panelId} className="life-guide-popover" role="dialog" aria-label={t('guide.popoverTitle', { project: projectName })}>
          <p className="hint">{t('projects.notParticipating.body')}</p>
          <JoinGuideBody workspaceId={workspaceId} projectId={projectId} projectName={projectName} />
          <div className="dialog-actions">
            <Button type="button" variant="ghost" onClick={() => { setOpen(false); button.current?.focus() }}>{t('guide.popoverClose')}</Button>
          </div>
        </div>
      ) : null}
    </span>
  )
}
