import { useRecordVisit } from '../modules/recent/useRecordVisit'
import { ChosenSelect } from '../design/ChosenSelect'
import { MuteButton } from '../modules/attention/MuteButton'
import { FavoriteButton } from '../modules/personal/SavedButtons'
import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import type { Channel } from '@penfii/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { createPortal } from 'react-dom'
import { api } from '../api'
import { useI18n } from '../i18n/I18nProvider'
import { useSession } from '../modules/identity'
import { queryKeys } from '../data/queryKeys'
import { queries } from '../data/queries'
import { NotFoundState } from '../ui/NotFoundState'
import { QueryError } from '../ui/QueryError'
import { ConversationUnavailable } from '../modules/conversations/ConversationUnavailable'
import { targetMessageOf } from '../modules/conversations/messageHref'
import { ChannelLifecycleSection } from '../modules/spaces/ChannelLifecycleSection'
import { ArchivedChip } from '../modules/spaces/ArchivedChip'
import { SpaceUnavailable } from '../modules/spaces/SpaceUnavailable'
import { channelReadOnlyBy } from '../modules/spaces/lifecycle'
import { ConversationPane } from './ConversationPane'
import { MemberStack } from '../modules/people/MemberStack'
import { channelScopeLabel, visibilityLabel } from '../modules/spaces/visibilityLabel'
import { canChangeChannel, canChangeVisibility, canInviteToChannel, canLeaveChannel, canRunChannelPeople, canSetChannelRoles } from '../modules/spaces/capabilities'
import { ChannelMembersDialog } from '../modules/spaces/ChannelMembersDialog'
import { LeaveChannelButton } from '../modules/spaces/LeaveChannelButton'
import { Button, useConfirm } from '../design/ui'
import { useIsMobile } from '../design/useIsMobile'
import { ChannelWebhooksButton } from '../modules/conversations/ChannelWebhooks'
import { useWorkspaceRole } from '../modules/spaces/useWorkspaceRole'
import { noAnswer } from '../ui/lostAnswer'

const ChannelDescription = lazy(() => import('../modules/spaces/ChannelDescription'))
const ChannelName = lazy(() => import('../modules/spaces/ChannelName'))

export function ConversationFrame() {
  const { t } = useI18n()
  const params = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const workspaceId = params.workspaceId
  const conversationId = params.conversationId
  const rootId = params.rootId
  const session = useSession()
  const workspaceRole = useWorkspaceRole(workspaceId ?? '')
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  // On a phone the ☆ sits in the top bar's free corner, so the header needs no row of its own for it (CA-19).
  const phone = useIsMobile()
  const [barEnd, setBarEnd] = useState<HTMLElement | null>(null)
  useEffect(() => {
    setBarEnd(phone ? document.querySelector<HTMLElement>('.mobile-shell:not([data-thread]) > .mobile-bar .mobile-bar-end') : null)
  }, [phone])
  const [peopleOpen, setPeopleOpen] = useState(false)
  const space = useQuery({ ...queries.space(workspaceId ?? ''), enabled: Boolean(workspaceId) })

  const listed = space.data?.channels.find((item) => item.conversationId === conversationId)
  const memberProjectId = listed?.projectId
  // Everyone in the Project reads its public channels; a private one is read by its own members only.
  const privateChannelId = memberProjectId && listed?.visibility === 'PRIVATE' ? listed.id : undefined
  const projectMembers = useQuery({ ...queries.projectMembers(memberProjectId ?? ''), enabled: Boolean(memberProjectId) && !privateChannelId })
  const channelMembers = useQuery({ ...queries.channelMembers(privateChannelId ?? ''), enabled: Boolean(privateChannelId) })
  const members = privateChannelId ? channelMembers.data : projectMembers.data

  // A conversation missing from the list is called unavailable only after the list was read again for it: a list read before
  // the person was put into the channel (or before a conversation was made) must not decide.
  const dmListed = space.data?.dms.some((item) => item.conversationId === conversationId)
  // A conversation in my own list, shown: a visit to its channel or direct message (a thread counts for its channel) (PFI-149).
  useRecordVisit(workspaceId ?? '', 'CONVERSATION', conversationId ?? '', Boolean(listed || dmListed))
  const missing = space.isSuccess && !listed && !dmListed
  const [confirmedMissing, setConfirmedMissing] = useState<string | null>(null)
  useEffect(() => {
    if (!missing || !workspaceId || !conversationId || confirmedMissing === conversationId) return
    let cancelled = false
    void queryClient
      .fetchQuery({ ...queries.space(workspaceId), staleTime: 0 })
      .then((fresh) => {
        const there = fresh.channels.some((item) => item.conversationId === conversationId) || fresh.dms.some((item) => item.conversationId === conversationId)
        if (!cancelled && !there) setConfirmedMissing(conversationId)
      })
      // A list that cannot be read is the list's own error (shown below, with a way to try again), not a missing conversation.
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  // Any invalidation of the channel list (`unread.changed` when counts cannot go into it, `space.changed`, a reconnect's
  // `user.ready`, a change made on this screen) can cancel the confirmation read above. The replacement read updates this timestamp; run the unavailable
  // check again if its promise was the one that got cancelled. The first `user.ready` of a page load no longer does that
  // (PFI-137: it reads again only when the access version moved), but the other causes remain, so this stays.
  }, [missing, workspaceId, conversationId, confirmedMissing, queryClient, space.dataUpdatedAt])

  // The open conversation's read was refused, so it already shows that it cannot be opened. That screen stays where it is while
  // the list is read again and after: nothing takes its place but the notice of the trash, for those who can restore it.
  const [gone, setGone] = useState<string | null>(null)
  const saidGone = gone !== null && gone === conversationId
  // Put back after that: a new pane, which reads the conversation again.
  const [returns, setReturns] = useState(0)
  const leftList = useRef(false)
  useEffect(() => {
    if (saidGone && missing) leftList.current = true
    else if (leftList.current && !missing) {
      leftList.current = false
      setGone(null)
      setReturns((count) => count + 1)
    }
  }, [saidGone, missing])
  const lifecycle = useQuery({ ...queries.channelLifecycle(conversationId ?? ''), enabled: saidGone && missing && confirmedMissing === conversationId })
  const restorable = Boolean(lifecycle.data?.trashed && lifecycle.data.canRestore)

  if (!workspaceId || !conversationId) return <NotFoundState />
  // Who is signed in is not known yet (or could not be read): not a conversation that is missing.
  if (!session.data) return session.isError ? <div className="page-scroll"><QueryError query={session} /></div> : <p className="hint" role="status">{t('loading')}</p>
  const channel = space.data?.channels.find((item) => item.conversationId === conversationId)
  const dm = space.data?.dms.find((item) => item.conversationId === conversationId)
  const team = space.data?.teams.find((item) => item.id === channel?.teamId)
  const project = space.data?.projects.find((item) => item.id === channel?.projectId)
  const peerName = dm?.peers.map((peer) => peer.displayName).join(', ')
  // A conversation the person cannot read is not in their Space: say so, and where to go, instead of a page stuck on "loading".
  if (!channel && !dm && space.isError) return <div className="page-scroll"><QueryError query={space} /></div>
  // A channel in the trash is found by nobody; the people who may restore it are told so (a DM answers "not found" and ends here).
  if (missing && confirmedMissing === conversationId && (!saidGone || restorable)) {
    return <SpaceUnavailable kind="CHANNEL" id={conversationId} workspaceId={workspaceId} fallback={<ConversationUnavailable workspaceId={workspaceId} projectId={params.projectId} conversationId={conversationId} forMessage={targetMessageOf(searchParams) !== null} />} />
  }
  if (missing && !saidGone) return <p className="hint" role="status">{t('loading')}</p>
  // A place that is archived (its own or its Project's) cannot be favorited: the server refuses it, so no star is offered.
  const archivedPlace = (['CHANNEL', 'PROJECT'] as const).some((by) => by === (channel ? channelReadOnlyBy(channel, project, team) : null))
  const title = channel ? `# ${channel.name}` : peerName || (dm ? t('dm.short') : t('loading'))
  const scopeText = channel ? channelScopeLabel(t, channel.visibility, project?.name, team?.name) : null
  const namesProject = channel?.visibility === 'PUBLIC' && team && project
  const subtitle = [namesProject ? null : project?.name, scopeText, members ? t('conversation.memberCount', { count: members.length }) : null]
    .filter((item): item is string => Boolean(item))
    .join(' · ')
  // Threads stay in the part of the app the conversation was opened from (Chat or its Project).
  const threadBase = params.projectId
    ? `/w/${workspaceId}/projects/${params.projectId}/chat/${conversationId}`
    : `/w/${workspaceId}/c/${conversationId}`
  const names: Record<string, string> = { [session.data.id]: session.data.displayName }
  for (const peer of dm?.peers ?? []) names[peer.id] = peer.displayName

  return (
    <div className="conversation-frame">
      {saidGone && missing ? null : <header className="context-bar">
        <div>
          <h1>{title}{archivedPlace ? <ArchivedChip /> : null}</h1>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
        {dm && !barEnd ? (
          <div className="context-actions">
            <FavoriteButton workspaceId={workspaceId} kind="DM" targetId={dm.conversationId} />
          </div>
        ) : null}
        {barEnd && (dm || (channel && !archivedPlace)) ? createPortal(<FavoriteButton workspaceId={workspaceId} kind={dm ? 'DM' : 'CHANNEL'} targetId={dm ? dm.conversationId : channel!.id} />, barEnd) : null}
        {channel ? (
          <div className="context-actions">
            <MemberStack members={members ?? []} />
            {barEnd || archivedPlace ? null : <FavoriteButton workspaceId={workspaceId} kind="CHANNEL" targetId={channel.id} />}
            <MuteButton channelId={channel.id} />
            {/* A member who does not run the channel's people still sees them here, and invites when the channel allows it. */}
            {channel.visibility === 'PRIVATE' && !canRunChannelPeople(channel, project) ? (
              <ChannelPeopleButton workspaceId={workspaceId} channelId={channel.id} canAdd={canInviteToChannel(channel, project)} canSetRoles={false} canRemove={false} canSetInvites={false} allowMemberInvites={channel.allowMemberInvites} open={peopleOpen} onOpenChange={setPeopleOpen} />
            ) : null}
            {canLeaveChannel(channel) ? (
              <LeaveChannelButton
                channelId={channel.id}
                channelName={channel.name}
                userId={session.data.id}
                onChooseManager={() => {
                  setSearchParams((current) => { const next = new URLSearchParams(current); next.set('settings', '1'); next.set('members', '1'); return next })
                }}
                onLeft={() => {
                  // Go first: the channel is no longer in the list, and a page for it would say "not found".
                  void navigate(params.projectId ? `/w/${workspaceId}/projects/${params.projectId}/chat` : `/w/${workspaceId}/chat`)
                  void queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
                }}
              />
            ) : null}
          </div>
        ) : null}
      </header>}
      <ConversationPane
        key={returns}
        onGone={() => setGone(conversationId)}
        workspaceId={workspaceId}
        conversationId={conversationId}
        threadRootId={rootId ?? null}
        currentUserId={session.data.id}
        names={names}
        showDmWarning={false}
        heading={title}
        threadBase={threadBase}
        projectId={params.projectId}
      />
      {channel && searchParams.get('settings') === '1' ? createPortal(
        <ChannelSettingsPanel
          key={channel.id}
          workspaceId={workspaceId}
          channel={channel}
          project={project}
          team={team}
          workspaceRole={workspaceRole}
          peopleOpen={searchParams.get('members') === '1'}
          onPeopleOpenChange={(open) => setSearchParams((current) => { const next = new URLSearchParams(current); if (open) next.set('members', '1'); else next.delete('members'); return next })}
          onChanged={() => void queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })}
          onClose={() => setSearchParams((current) => { const next = new URLSearchParams(current); next.delete('settings'); next.delete('members'); return next })}
        />, document.body,
      ) : null}
    </div>
  )
}

function ChannelSettingsPanel({ workspaceId, channel, project, team, workspaceRole, peopleOpen, onPeopleOpenChange, onChanged, onClose }: {
  workspaceId: string
  channel: Channel
  project: { id: string; name: string; canManage?: boolean; archivedAt?: string | null } | undefined
  team: { id: string; name: string; archivedAt?: string | null } | undefined
  workspaceRole: string | undefined
  peopleOpen: boolean
  onPeopleOpenChange: (open: boolean) => void
  onChanged: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const panel = useRef<HTMLElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panel.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      // A dialog open over the panel owns Esc, also when focus fell out of it (its form was replaced, CA-16).
      if ((event.target instanceof Element && event.target.closest('dialog[open]')) || document.querySelector('dialog[open]')) return
      if (event.key === 'Escape') { event.stopPropagation(); closeRef.current(); return }
      if (event.key === 'Tab') {
        const focusable = [...(panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])') ?? [])]
        if (!focusable.length) { event.preventDefault(); panel.current?.focus(); return }
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => { document.removeEventListener('keydown', onKey, true); if (previous?.isConnected) previous.focus() }
  }, [])
  const canManage = canChangeChannel(channel, workspaceRole, project)
  const canVisibility = canChangeVisibility(channel, workspaceRole, project)
  const canPeople = channel.visibility === 'PRIVATE' && canRunChannelPeople(channel, project)
  return (
    <div className="channel-settings-layer">
      <button className="channel-settings-backdrop" type="button" aria-label={t('close')} onClick={onClose} />
      <aside ref={panel} className="channel-settings-panel" role="dialog" aria-modal="true" aria-label={t('channel.settings')} tabIndex={-1}>
        <header className="channel-settings-head"><div><h2>{t('channel.settings')}</h2><p># {channel.name}</p></div><Button type="button" variant="secondary" onClick={onClose}>{t('close')}</Button></header>
        <div className="channel-settings-body">
          {canManage ? (
            <Suspense fallback={null}>
              <ChannelName key={channel.id} channel={channel} reread={() => queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })} onChanged={onChanged} />
            </Suspense>
          ) : null}
          <section>
            <h3>{t('shell.channel.description')}</h3>
            <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}>
              <ChannelDescription channel={channel} canEdit={canManage} onChanged={onChanged} reread={() => queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })} />
            </Suspense>
            <small className="field-hint">{t('channel.descriptionHint')}</small>
          </section>
          {canManage ? <section><ChannelWebhooksButton channelId={channel.id} /></section> : null}
          {canVisibility ? <section><h3>{t('channel.visibility')}</h3><VisibilitySelect channelId={channel.id} visibility={channel.visibility} inProject={Boolean(channel.projectId)} publicLabel={channelScopeLabel(t, 'PUBLIC', project?.name, team?.name)} onChanged={onChanged} /></section> : null}
          {canPeople ? <section><h3>{t('channel.people')}</h3><ChannelPeopleButton workspaceId={workspaceId} channelId={channel.id} canAdd={canInviteToChannel(channel, project)} canSetRoles={canSetChannelRoles(channel, project)} canRemove={canRunChannelPeople(channel, project)} canSetInvites={canRunChannelPeople(channel, project)} allowMemberInvites={channel.allowMemberInvites} open={peopleOpen} onOpenChange={onPeopleOpenChange} /></section> : null}
          {canManage ? <section><ChannelLifecycleSection workspaceId={workspaceId} channel={channel} readOnlyBy={channelReadOnlyBy(channel, project, team)} onChanged={onChanged} /></section> : null}
          {!canManage && !canVisibility && !canPeople ? <p className="hint">{t('channel.settingsReadOnly')}</p> : null}
        </div>
      </aside>
    </div>
  )
}


function ChannelPeopleButton({
  workspaceId,
  channelId,
  canAdd,
  canSetRoles,
  canRemove,
  canSetInvites,
  allowMemberInvites,
  open,
  onOpenChange,
}: {
  workspaceId: string
  channelId: string
  canAdd: boolean
  canSetRoles: boolean
  canRemove: boolean
  canSetInvites: boolean
  allowMemberInvites?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const setOpen = onOpenChange
  return (
    <>
      <Button type="button" onClick={() => setOpen(true)}>
        {t('channel.addPeople')}
      </Button>
      <ChannelMembersDialog open={open} onClose={() => setOpen(false)} workspaceId={workspaceId} channelId={channelId} canAdd={canAdd} canSetRoles={canSetRoles} canRemove={canRemove} canSetInvites={canSetInvites} allowMemberInvites={allowMemberInvites} />
    </>
  )
}

function VisibilitySelect({
  channelId,
  visibility,
  inProject,
  publicLabel,
  onChanged,
}: {
  channelId: string
  visibility: 'PUBLIC' | 'PRIVATE'
  inProject: boolean
  publicLabel: string
  onChanged: () => void
}) {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const [value, setValue] = useState(visibility)
  const [error, setError] = useState<false | 'lost.done' | 'error.generic'>(false)
  // What the server has is shown, also when it did change it and its answer was lost.
  useEffect(() => setValue(visibility), [visibility])
  // Turning it private closes it to everyone who is not a member; turning it public shows what was said
  // in it to people who could not read it. Neither changes who is a member. Say so before doing it.
  async function change(next: 'PUBLIC' | 'PRIVATE') {
    if (next === value) return
    const body = next === 'PRIVATE' ? t('channel.visibility.confirmPrivate') : t('channel.visibility.confirmPublic')
    if (!(await confirm({ title: t('channel.visibility'), body, confirmLabel: t('channel.visibility.change'), tone: next === 'PUBLIC' ? 'danger' : 'primary' }))) return
    setValue(next)
    setError(false)
    void api.updateChannel(channelId, { visibility: next }).then(onChanged).catch((caught: unknown) => {
      setValue(visibility)
      setError(noAnswer(caught) ? 'lost.done' : 'error.generic')
      if (noAnswer(caught)) onChanged()
    })
  }
  return (
    <>
      {dialog}
      <label className="hint">
        {/* The section's title is the visible name; the control keeps it for assistive technology. */}
        <span className="visually-hidden">{t('channel.visibility')}</span>
        <ChosenSelect
          value={value}
          onChoose={(next) => void change(next === 'PRIVATE' ? 'PRIVATE' : 'PUBLIC')}
        >
          <option value="PUBLIC">{publicLabel}</option>
          <option value="PRIVATE">{visibilityLabel(t, 'PRIVATE', inProject)}</option>
        </ChosenSelect>
        {error ? <span className="form-error">{t(error)}</span> : null}
      </label>
    </>
  )
}
