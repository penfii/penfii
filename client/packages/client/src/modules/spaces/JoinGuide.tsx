import { useEffect, useId, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { JoinGuideContact, Project, ProjectJoinGuide } from '@penfii/contracts'
import { api } from '../../api'
import { Avatar, Button } from '../../design/ui'
import { useIsMobile } from '../../design/useIsMobile'
import { useSheetBack } from '../../design/sheetHistory'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { useSession } from '../identity'
import { lostRead } from '../../ui/QueryError'
import './lifecycle.css'

/**
 * What a DM opened from the guide asks the conversation to do with its composer (never sent by itself): put the sentence in
 * an empty box (`inserted`), or tell that a draft already there was left alone (`kept`).
 */
export type DmPrefill = { prefill?: string; joinNotice?: 'inserted' | 'kept' }

/** The people to ask about a Project the person cannot enter: its contactable admins, read when the guide opens. */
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
      const state: DmPrefill = prefill ? { prefill, joinNotice: 'inserted' } : { joinNotice: 'kept' }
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

/** The notice above a DM composer that was opened from the guide: the sentence was put in, or a draft was left alone. Dismissible. */
export function JoinPrefillNotice({ kind, onDismiss }: { kind: 'inserted' | 'kept'; onDismiss: () => void }) {
  const { t } = useI18n()
  return (
    <div className="draft-notice" role="status">
      <span>{t(kind === 'inserted' ? 'guide.noticeInserted' : 'guide.noticeKept')}</span>
      <button type="button" onClick={onDismiss}>{t('draft.dismiss')}</button>
    </div>
  )
}

/**
 * The contacts of a guide, each with "Send a message"; shared by the access screen and the list card's popover. Project
 * admins carry their name and avatar only; the Workspace's admins stand in when the Project has none, and say so.
 */
export function JoinGuideContacts({ workspaceId, projectId, projectName, guide }: { workspaceId: string; projectId: string; projectName: string; guide: ProjectJoinGuide }) {
  const { t } = useI18n()
  const { message, pending, failure } = useMessageContact(workspaceId, projectId, projectName)
  const heading = useId()
  if (guide.contacts.length === 0) return <p className="hint">{t('guide.noContact')}</p>
  const fallback = guide.contactScope === 'WORKSPACE_ADMINS'
  return (
    <section className="life-guide" aria-labelledby={heading}>
      <h3 id={heading}>{fallback ? t('guide.workspaceAdmins') : t('guide.admins')}</h3>
      {fallback ? <p className="hint">{t('guide.workspaceIntro')}</p> : null}
      <ul className="life-guide-list">
        {guide.contacts.map((contact) => (
          <li key={contact.userId} className="life-guide-row">
            <span className="life-guide-person">
              <Avatar name={contact.displayName} userId={contact.userId} hasAvatar={contact.hasAvatar} revision={contact.avatarRevision} initial />
              <span>
                <strong>{contact.displayName}</strong>
                {fallback && contact.role ? <small>{t(`guide.role.${contact.role}`)}</small> : null}
              </span>
            </span>
            <Button
              type="button"
              variant="secondary"
              disabled={pending !== null}
              aria-busy={pending === contact.userId ? true : undefined}
              aria-label={t('guide.messageTo', { name: contact.displayName })}
              onClick={() => void message(contact)}
            >
              {pending === contact.userId ? t('guide.opening') : t('guide.message')}
            </Button>
            {failure?.userId === contact.userId ? (
              <p className="board-error life-guide-failure" role="alert">
                {failure.kind === 'unavailable' ? t('guide.unavailable') : t('guide.dmFailed')}
                {failure.kind === 'open' ? <>{' '}<Button type="button" variant="ghost" onClick={() => void message(contact)}>{t('guide.retry')}</Button></> : null}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      <p className="hint life-guide-hint"><span aria-hidden="true" className="life-guide-info">ⓘ</span> {t('guide.hint')}</p>
    </section>
  )
}

/** Two neutral rows whatever the number of contacts, so the block does not jump when they arrive. */
function GuideSkeleton() {
  const { t } = useI18n()
  return (
    <div className="life-guide" role="status">
      <ul className="life-guide-list life-guide-skeleton" aria-hidden="true">
        <li className="life-guide-row"><span className="life-guide-bar" /></li>
        <li className="life-guide-row"><span className="life-guide-bar" /></li>
      </ul>
      <p className="hint">{t('guide.loading')}</p>
    </div>
  )
}

/**
 * A guide that is loading, failed (with a retry) or ready: the same in the screen and the popover. When the Project has just
 * become the person's own (the guide answers "not found" and the Space says they take part) it says so and offers to open it.
 */
export function JoinGuideBody({ workspaceId, projectId, projectName, enabled = true }: { workspaceId: string; projectId: string; projectName: string; enabled?: boolean }) {
  const { t } = useI18n()
  const guide = useJoinGuide(projectId, enabled)
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 && joinGuideIsGone(guide.error) })
  if (guide.isPending) return <GuideSkeleton />
  if (joinGuideIsGone(guide.error)) {
    const member = space.data?.projects.find((project) => project.id === projectId)?.participating === true
    if (!member) return <p className="hint" role="status">{t('notFound')}</p>
    return (
      <p className="hint life-guide-now" role="status">
        {t('guide.nowMember')} <Link className="btn btn-secondary" to={`/w/${workspaceId}/projects/${projectId}`}>{t('guide.openProject')}</Link>
      </p>
    )
  }
  if (lostRead(guide) || !guide.data) {
    return (
      <p className="board-error" role="alert">
        {t('guide.loadError')} <Button type="button" variant="secondary" onClick={() => void guide.refetch()}>{t('guide.retry')}</Button>
      </p>
    )
  }
  return <JoinGuideContacts workspaceId={workspaceId} projectId={projectId} projectName={projectName} guide={guide.data} />
}

/**
 * The admins to ask, as a stack of at most three avatars with the same data and order as the guide (a list row carries them
 * in the Space, so no row asks for them). Each avatar is named by the person's display name. Nothing tells how many admins
 * there are. A Project whose guide falls back to the Workspace's admins has none in the Space and shows no stack.
 */
export function JoinContactStack({ project }: { project: Pick<Project, 'joinContacts'> }) {
  const { t } = useI18n()
  const contacts = project.joinContacts?.contacts ?? []
  if (contacts.length === 0) return null
  return (
    <span className="life-guide-stack">
      <span className="life-guide-stack-label" aria-hidden="true">{t('guide.stackLabel')}</span>
      <ul className="life-guide-stack-list" aria-label={t('guide.stackLabel')}>
        {contacts.map((contact) => (
          <li key={contact.userId}>
            <Avatar name={contact.displayName} userId={contact.userId} hasAvatar={contact.hasAvatar} revision={contact.avatarRevision} initial />
            <span className="visually-hidden">{contact.displayName}</span>
          </li>
        ))}
      </ul>
    </span>
  )
}

/**
 * The list card's "How to ask to join" button and its popover (a bottom sheet on a phone, where Back closes it and the button
 * reads "Ask to join"): the same content as the access screen, read only when the button is pressed. Esc, a press outside or
 * the close button closes it and the focus goes back to the button.
 */
export function JoinGuidePopover({ workspaceId, projectId, projectName }: { workspaceId: string; projectId: string; projectName: string }) {
  const { t } = useI18n()
  const mobile = useIsMobile()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const close = () => {
    setOpen(false)
    button.current?.focus()
  }
  useSheetBack(open, close)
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
        {mobile ? t('guide.howToShort') : t('guide.howTo')}
      </button>
      {open ? (
        <div id={panelId} className="life-guide-popover" role="dialog" aria-label={t('guide.popoverTitle', { project: projectName })}>
          <p className="hint">{t('projects.notParticipating.body')}</p>
          <JoinGuideBody workspaceId={workspaceId} projectId={projectId} projectName={projectName} />
          <div className="dialog-actions">
            <Button type="button" variant="ghost" onClick={close}>{t('guide.popoverClose')}</Button>
          </div>
        </div>
      ) : null}
    </span>
  )
}
