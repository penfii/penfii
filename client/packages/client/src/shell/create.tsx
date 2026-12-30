import { createContext, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { TypedDialog } from '../ui/TypedDialog'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError, isNotFound, newIdempotencyKey } from '@penfii/api-client'
import type { InvitationCreated, Space, Team, TeamRole } from '@penfii/contracts'
import { activeTeams } from '../modules/spaces/teamState'
import { useNavigate } from 'react-router'
import { useSession } from '../modules/identity'
import { api } from '../api'
import { Button, Field, Select } from '../design/ui'
import { MultiSelect } from '../design/MultiSelect'
import { useSubmitOnce } from '../design/useSubmitOnce'
import { useI18n } from '../i18n/I18nProvider'
import { queryKeys } from '../data/queryKeys'
import { queries } from '../data/queries'
import { openPendingDm } from './pendingDm'
import { startedConversation } from './pendingDm'
import { errorText } from '../ui/errorText'
import { channelNameProblem, classifyCreateFailure, descriptionProblem, CHANNEL_DESCRIPTION_MAX, CHANNEL_NAME_MAX, type CreateFailure } from './channelName'
import { useTicketPrefix } from '../modules/work/useTicketPrefix'
import { PersonPicker } from '../modules/spaces/PersonPicker'
import { TEAM_ROLES } from '../modules/spaces/TeamMembersPanel'
import { visibilityHint, visibilityLabel } from '../modules/spaces/visibilityLabel'
import { InviteResult } from '../modules/admin/InviteResult'
import { ShortMarkdownField } from '../modules/markdown-editor/ShortField'
import { shortLength, shortText } from '../ui/shortCount'
import type { MarkdownEditorHandle } from '../modules/markdown-editor/types'
import { refreshTeamData } from '../modules/spaces/teamState'
import { focusFirstOver } from '../ui/countedInput'
import { TICKET_PREFIX_MAX } from '../ui/fieldLimits'
import { LABEL_MAX } from '../ui/labelRule'
import { QueryError } from '../ui/QueryError'
import { noAnswer } from '../ui/lostAnswer'

export type CreateKind = 'team' | 'project' | 'channel' | 'dm' | 'group' | 'invite' | 'task' | 'document'

export const CreateContext = createContext<((kind: CreateKind, projectId?: string) => void) | null>(null)

export function useCreate(): (kind: CreateKind, projectId?: string) => void {
  const open = useContext(CreateContext)
  if (!open) throw new Error('CreateProvider is required')
  return open
}

/** The same as `useCreate`, or null outside the shell (a screen shown on its own, or in a test). */
export function useCreateIfAvailable(): ((kind: CreateKind, projectId?: string) => void) | null {
  return useContext(CreateContext)
}

export function CreateProvider({
  workspaceId,
  space,
  children,
}: {
  workspaceId: string
  space: Space | undefined
  children: ReactNode
}) {
  const [request, setRequest] = useState<{ kind: CreateKind; projectId?: string } | null>(null)
  return (
    <CreateContext.Provider value={(kind, projectId) => setRequest({ kind, projectId })}>
      {children}
      <CreateDialogs
        workspaceId={workspaceId}
        space={space}
        kind={request?.kind ?? null}
        projectId={request?.projectId}
        onClose={() => setRequest(null)}
      />
    </CreateContext.Provider>
  )
}

function CreateDialogs({
  workspaceId,
  space,
  kind,
  projectId,
  onClose,
}: {
  workspaceId: string
  space: Space | undefined
  kind: CreateKind | null
  projectId?: string
  onClose: () => void
}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [notice, setNotice] = useState<string | null>(null)
  const [invited, setInvited] = useState<InvitationCreated | null>(null)
  const teams = space?.teams ?? []
  const offerTeams = activeTeams(teams)

  // A retry is told apart by its key, or its own channel would refuse the name: sending the same form again (after no answer
  // came back) reuses the key and gets the channel the first request made; a changed form, or a new dialog, gets a new one.
  const channelAttempt = useRef<{ body: string; key: string } | null>(null)

  useEffect(() => {
    setNotice(null)
    setInvited(null)
    channelAttempt.current = null
  }, [kind])

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
  }

  // One request at a time for every form that goes through `saved`: a second click or Enter while the first is on the
  // wire would create a second Team, Project or channel. While it runs the dialog also cannot be closed, or a result
  // the person never saw would leave a channel behind.
  const { busy, run, isWorking } = useSubmitOnce()

  /**
   * Runs `action`, then closes. A failure is shown above the form, or by `onFailure` when the form says it its own way; the
   * form keeps what was typed. A second submit while the first is on its way is skipped (`useSubmitOnce`).
   */
  async function saved(action: () => Promise<void>, onFailure?: (caught: unknown) => Promise<void>) {
    if (isWorking()) return
    setNotice(null)
    const result = await run(async () => {
      await action()
      await refresh()
    })
    if (result.status === 'done') onClose()
    else if (result.status === 'failed') {
      if (onFailure) await onFailure(result.error)
      else if (noAnswer(result.error)) {
        // These have no key: a repeat may make a second one. The lists behind the dialog are read again, to be looked at.
        await refresh().catch(() => undefined)
        setNotice(t('lost.check'))
      }
      else setNotice(isNotFound(result.error) ? t('notFound') : errorText(result.error, t('error.generic'), t('error.dbUnavailable')))
    }
  }

  /** The text for a failed channel creation, or the name field's own error. The server's English message is never shown. */
  async function channelFailure(caught: unknown): Promise<string | null> {
    const failure: CreateFailure = classifyCreateFailure(caught)
    if (failure === 'name') return t('channel.nameRejected')
    if (failure === 'nameTaken') return t('channel.nameTaken')
    if (failure === 'uncertain') await refresh().catch(() => undefined)
    setNotice(t(`channel.failed.${failure}`))
    return null
  }

  const unavailable = kind === 'task' || kind === 'document'
  const title =
    kind === 'team'
      ? t('create.team')
      : kind === 'project'
        ? t('create.project')
        : kind === 'channel'
          ? t('create.channel')
      : kind === 'dm'
        ? t('shell.chat.newDm')
        : kind === 'group'
          ? t('shell.chat.newGroup')
          : kind === 'invite'
              ? t('create.invite')
              : kind === 'task'
                ? t('create.task')
                : kind === 'document'
                  ? t('create.document')
                  : ''

  return (
    <TypedDialog open={kind != null} title={title} guard={!busy} onClose={() => { if (!isWorking()) onClose() }} presentation="full" size={kind === 'invite' ? 'md' : undefined}>
      {notice ? <p className="form-error" role="alert">{notice}</p> : null}
      {unavailable ? (
        <>
          <p>{t('create.unavailableBody')}</p>
          <Button variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
        </>
      ) : null}
      {kind === 'team' ? (
        <TeamDialog
          workspaceId={workspaceId}
          onSubmit={(body) => void saved(async () => {
            await api.createTeam(workspaceId, body)
            // The member counts of the Team lists come from the people list, not from the space.
            await refreshTeamData(queryClient, workspaceId)
          })}
        />
      ) : null}
      {kind === 'project' ? (
        <ProjectDialog
          workspaceId={workspaceId}
          teams={offerTeams}
          busy={busy}
          onSubmit={(name, teamIds, ticketPrefix) => void saved(async () => {
            const project = await api.createProject(workspaceId, { name, teamIds, ticketPrefix })
            void navigate(`/w/${workspaceId}/projects/${project.id}`)
          })}
        />
      ) : null}
      {kind === 'channel' ? (
        <ChannelDialog
          projectId={projectId ?? null}
          space={space}
          onClose={onClose}
          busy={busy}
          onSubmit={async (body) => {
            let fieldError: string | null = null
            await saved(async () => {
              const sent = JSON.stringify(body)
              if (channelAttempt.current?.body !== sent) channelAttempt.current = { body: sent, key: newIdempotencyKey() }
              const channel = await api.createChannel(workspaceId, body, channelAttempt.current.key)
              channelAttempt.current = null
              if (body.projectId) void navigate(`/w/${workspaceId}/projects/${body.projectId}/chat/${channel.conversationId}`)
              else void navigate(`/w/${workspaceId}/c/${channel.conversationId}`)
            }, async (caught) => {
              fieldError = await channelFailure(caught)
            })
            return fieldError
          }}
        />
      ) : null}
      {kind === 'dm' || kind === 'group' ? (
        <PeopleDialog
          workspaceId={workspaceId}
          space={space}
          multiple={kind === 'group'}
          onClose={onClose}
        />
      ) : null}
      {kind === 'invite' ? (
        <InviteDialog
          workspaceId={workspaceId}
          invited={invited}
          teams={offerTeams}
          onClose={onClose}
          onSubmit={async (email, role, teamId) => {
            setNotice(null)
            setInvited(null)
            try {
              const created = await api.createInvitation(workspaceId, { email, role, teamId })
              setInvited(created)
              await queryClient.invalidateQueries({ queryKey: queryKeys.adminInvitations(workspaceId) })
              await queryClient.invalidateQueries({ queryKey: queryKeys.all.adminAudit(workspaceId) })
              return true
            } catch (caught) {
              if (noAnswer(caught)) {
                void queryClient.invalidateQueries({ queryKey: queryKeys.adminInvitations(workspaceId) })
                setNotice(t('lost.invite'))
              } else if (isApiError(caught) && caught.code === 'already_member') setNotice(t('admin.invite.alreadyMember'))
              else if (isApiError(caught) && caught.code === 'invitation_open') setNotice(t('admin.invite.open'))
              else if (isApiError(caught) && caught.code === 'team_archived') setNotice(t('invite.teamArchived'))
              else if (isApiError(caught) && caught.status === 403) setNotice(t('admin.invite.roleNotAllowed'))
              else if (isApiError(caught) && caught.status === 409) setNotice(t('account.exists'))
              else setNotice(isNotFound(caught) ? t('notFound') : errorText(caught, t('error.generic'), t('error.dbUnavailable')))
              return false
            }
          }}
        />
      ) : null}
    </TypedDialog>
  )
}

/** A Team starts with at least one member, each with a role chosen here; the creator is in it only if added. */
function TeamDialog({ workspaceId, onSubmit }: { workspaceId: string; onSubmit: (body: { name: string; description?: string; members: Array<{ userId: string; role: TeamRole }> }) => void }) {
  const { t } = useI18n()
  const session = useSession()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [members, setMembers] = useState<Array<{ id: string; displayName: string; role: TeamRole }>>([])
  return (
    <form className="stack"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        if (focusFirstOver(event.currentTarget)) return
        if (members.some((member) => member.role === 'MANAGER')) {
          onSubmit({
            name: name.trim(),
            ...(description.trim() === '' ? {} : { description: description.trim() }),
            members: members.map((member) => ({ userId: member.id, role: member.role })),
          })
        }
      }}
    >
      <Field label={t('workspaces.name')} limit={{ value: name, max: LABEL_MAX }}>
        <input required value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Field label={t('teams.description')}>
        <textarea rows={2} value={description} placeholder={t('team.descriptionPlaceholder')} onChange={(event) => setDescription(event.target.value)} />
      </Field>
      <fieldset className="field">
        <legend>{t('team.members')}</legend>
        {!members.some((member) => member.role === 'MANAGER') ? <p className="hint">{t('team.members.need')}</p> : null}
        <ul className="plain-list">
          {members.map((member) => (
            <li key={member.id} className="row-actions">
              <span>{member.displayName}</span>
              <Select
                aria-label={`${member.displayName}: ${t('admin.teams.role')}`}
                value={member.role}
                onChange={(event) => setMembers((current) => current.map((item) => (item.id === member.id ? { ...item, role: event.target.value as TeamRole } : item)))}
              >
                {TEAM_ROLES.map((role) => <option key={role} value={role}>{t(`team.role.${role}`)}</option>)}
              </Select>
              <Button type="button" variant="ghost" aria-label={`${t('team.members.remove')} ${member.displayName}`} onClick={() => setMembers((current) => current.filter((item) => item.id !== member.id))}>
                {t('team.members.remove')}
              </Button>
            </li>
          ))}
        </ul>
        <PersonPicker
          workspaceId={workspaceId}
          taken={new Set(members.map((member) => member.id))}
          label={t('teamPage.addMembers')}
          preferUnaffiliated
          onPick={(person) => setMembers((current) => [...current, { ...person, role: 'MEMBER' }])}
        />
        {session.data && !members.some((member) => member.id === session.data.id) ? (
          <div className="row-actions">
            <Button type="button" variant="secondary" onClick={() => setMembers((current) => [...current, { id: session.data.id, displayName: session.data.displayName, role: 'MEMBER' }])}>{t('team.addMe')}</Button>
            <span className="hint">{t('team.addMe.hint')}</span>
          </div>
        ) : null}
      </fieldset>
      <Button type="submit" disabled={!members.some((member) => member.role === 'MANAGER')}>{t('team.create')}</Button>
    </form>
  )
}

function ProjectDialog({
  workspaceId,
  teams,
  busy = false,
  onSubmit,
}: {
  workspaceId: string
  teams: Array<{ id: string; name: string }>
  busy?: boolean
  onSubmit: (name: string, teamIds: string[], ticketPrefix: string) => void
}) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [teamIds, setTeamIds] = useState<string[]>([])
  const prefix = useTicketPrefix(workspaceId, name)
  return (
    <form className="stack"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        if (focusFirstOver(event.currentTarget)) return
        if (prefix.usable) onSubmit(name.trim(), teamIds, prefix.value.trim().toUpperCase())
      }}
    >
      <Field label={t('workspaces.name')} need="required" limit={{ value: name, max: LABEL_MAX }}>
        <input required value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Field label={t('work.prefix.label')} hint={prefix.hint} need={prefix.need} limit={{ value: prefix.value, max: TICKET_PREFIX_MAX }}>
        <input
          required
          value={prefix.value}
          autoCapitalize="characters"
          aria-invalid={prefix.touched && !prefix.usable}
          onChange={(event) => prefix.edit(event.target.value)}
        />
      </Field>
      {prefix.value ? <p className="hint prefix-preview">{t('work.prefix.preview', { key: `${prefix.value.trim().toUpperCase()}-001` })}</p> : null}
      <MultiSelect
        label={t('project.teams')}
        hint={t('project.teams.hint')}
        need="optional"
        options={teams.map((team) => ({ value: team.id, label: team.name }))}
        value={teamIds}
        onChange={setTeamIds}
        emptyText={t('channel.needParents')}
      />
      <Button type="submit" disabled={!prefix.usable || busy}>{t('create.project.submit')}</Button>
    </form>
  )
}

function ChannelDialog({
  projectId,
  space,
  onClose,
  busy,
  onSubmit,
}: {
  projectId: string | null
  space: Space | undefined
  onClose: () => void
  busy: boolean
  /** Resolves with the text for the name field when the server refused the name, otherwise null. */
  onSubmit: (body: { name: string; description: string | null; visibility: 'PUBLIC' | 'PRIVATE'; teamId: string | null; projectId: string | null }) => Promise<string | null>
}) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  // Nothing is said about the name before the first submit, nor on blur; after it every keystroke is checked again.
  const [submitted, setSubmitted] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const descriptionRef = useRef<MarkdownEditorHandle>(null)
  const errorId = useId()
  const problem = submitted ? channelNameProblem(name) : null
  const nameError = problem
    ? t(problem === 'blank' ? 'channel.nameRequired' : problem === 'tooLong' ? 'channel.nameTooLong' : 'channel.nameControl')
    : serverError
  const [description, setDescription] = useState('')
  const descriptionId = useId()
  // The server refuses a description it would also refuse for a name's reasons; said here so a refusal is never blamed on the name.
  // Over the limit is said by the field's own count; this is for what the count cannot show (a control character).
  const descriptionError = submitted && descriptionProblem(description) && shortLength(description) <= CHANNEL_DESCRIPTION_MAX ? t('channel.descriptionInvalid') : null
  const [visibility, setVisibility] = useState<'PUBLIC' | 'PRIVATE'>('PUBLIC')
  // A Team narrows a Project's channel to the people who are also in it; it is offered only inside a Project.
  const [teamId, setTeamId] = useState('')
  const teams = activeTeams(space?.teams ?? []).filter((team) => space?.projects.find((item) => item.id === projectId)?.teamIds.includes(team.id))
  return (
    <form className="stack"
      noValidate
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        if (busy) return
        setSubmitted(true)
        setServerError(null)
        const focusName = () => {
          nameRef.current?.focus()
          nameRef.current?.scrollIntoView?.({ block: 'center' })
        }
        if (channelNameProblem(name)) {
          focusName()
          return
        }
        if (descriptionProblem(description)) {
          descriptionRef.current?.focus()
          return
        }
        void onSubmit({
          name: name.trim(),
          description: shortText(description) === '' ? null : shortText(description),
          visibility,
          teamId: projectId && visibility === 'PUBLIC' && teamId ? teamId : null,
          projectId,
        }).then((fieldError) => {
          if (fieldError) {
            setServerError(fieldError)
            focusName()
          }
        })
      }}
    >
      <Field label={t('channel.name')} limit={{ value: name, max: CHANNEL_NAME_MAX }}>
        <input
          ref={nameRef}
          value={name}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? errorId : undefined}
          onChange={(event) => {
            setName(event.target.value)
            setServerError(null)
          }}
        />
      </Field>
      {/* Outside the label: the field's accessible name stays "Channel name"; aria-describedby adds the error. */}
      {nameError ? <small id={errorId} className="field-error field-error-block" role="alert">{nameError}</small> : null}
      {/* The short Markdown field as on the channel's own page (PFI-106/118): counted as the server counts, never cut. */}
      <div className="field short-markdown-host">
        <span className="field-label">{t('shell.channel.description')}</span>
        <ShortMarkdownField
          ref={descriptionRef}
          label={t('shell.channel.description')}
          value={description}
          maxChars={CHANNEL_DESCRIPTION_MAX}
          describedBy={descriptionError ? descriptionId : undefined}
          onChange={setDescription}
        />
      </div>
      {descriptionError ? <small id={descriptionId} className="field-error field-error-block" role="alert">{descriptionError}</small> : null}
      <Field label={t('channel.visibility')}>
        <select value={visibility} onChange={(event) => setVisibility(event.target.value === 'PRIVATE' ? 'PRIVATE' : 'PUBLIC')}>
          <option value="PUBLIC">{visibilityLabel(t, 'PUBLIC', projectId !== null)}</option>
          <option value="PRIVATE">{visibilityLabel(t, 'PRIVATE', projectId !== null)}</option>
        </select>
        <small className="field-hint">{visibilityHint(t, projectId !== null)}</small>
      </Field>
      {projectId && teams.length > 0 && visibility === 'PUBLIC' ? (
        <Field label={t('channel.team')} hint={t('channel.team.hint')}>
          <select value={teamId} onChange={(event) => setTeamId(event.target.value)}>
            <option value="">{t('docs.access.teamAll')}</option>
            {teams.map((team) => (
              <option key={team.id} value={team.id}>{team.name}</option>
            ))}
          </select>
        </Field>
      ) : null}
      <div className="dialog-actions">
        <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
        <Button type="submit" disabled={busy}>{busy ? t('channel.creating') : t('shell.channel.create')}</Button>
      </div>
    </form>
  )
}

function PeopleDialog({
  workspaceId,
  space,
  multiple,
  onClose,
}: {
  workspaceId: string
  space: Space | undefined
  multiple: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const session = useSession()
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const trimmed = query.trim()
  const results = useQuery({ ...queries.directorySearch(workspaceId, trimmed, 'person'), enabled: workspaceId.length > 0 })
  const people = results.data?.results.flatMap((hit) => (hit.type === 'person' && hit.person ? [hit.person] : [])) ?? []
  const [picked, setPicked] = useState<Array<{ id: string; displayName: string }>>([])

  function open(peers: Array<{ id: string; displayName: string }>) {
    if (!session.data || peers.length === 0) return
    const started = startedConversation(space?.dms ?? [], [session.data.id, ...peers.map((peer) => peer.id)])
    if (started) void navigate(`/w/${workspaceId}/c/${started.conversationId}`)
    else openPendingDm(navigate, workspaceId, peers)
    onClose()
  }

  return (
    <form className="stack"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        if (!multiple || picked.length < 2) return
        open(picked)
      }}
    >
      <Field label={t('shell.chat.search')}>
        <input data-lookup value={query} placeholder="bob" onChange={(event) => setQuery(event.target.value)} />
      </Field>
      <ul className="directory-list">
        {people.map((person) => (
          <li key={person.id}>
            <button
              type="button"
              className="directory-row"
              aria-pressed={multiple ? picked.some((item) => item.id === person.id) : undefined}
              onClick={() => {
                if (!session.data) return
                if (!multiple) {
                  open([{ id: person.id, displayName: person.displayName }])
                  return
                }
                setPicked((current) => (
                  current.some((item) => item.id === person.id)
                    ? current.filter((item) => item.id !== person.id)
                    : [...current, { id: person.id, displayName: person.displayName }]
                ))
              }}
            >
              <span>
                <strong>{person.displayName}</strong>
                <small>{person.username ? `@${person.username}` : person.email}</small>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {results.isError ? <QueryError query={results} message={t('error.generic')} compact /> : null}
      {multiple ? (
        <div className="dialog-actions">
          <p className="hint">{picked.length < 2 ? t('shell.chat.groupNeed') : picked.map((person) => person.displayName).join(', ')}</p>
          <Button type="submit" disabled={picked.length < 2}>{t('shell.chat.start')}</Button>
        </div>
      ) : null}
    </form>
  )
}

function InviteDialog({
  workspaceId,
  invited,
  teams,
  onClose,
  onSubmit,
}: {
  workspaceId: string
  invited: InvitationCreated | null
  teams: Team[]
  onClose: () => void
  onSubmit: (email: string, role: string, teamId: string | null) => Promise<boolean>
}) {
  const { t } = useI18n()
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('MEMBER')
  const [teamId, setTeamId] = useState('')
  const picked = teams.find((team) => team.id === teamId)
  const teamProjects = useQuery({ ...queries.teamProjects(workspaceId, picked?.id ?? ''), enabled: Boolean(picked) })
  const withRole = (teamProjects.data ?? []).filter((project) => project.teamRole !== null)
  const [sent, setSent] = useState(false)
  const workspaces = useQuery(queries.workspaces())
  const isOwner = workspaces.data?.find((workspace) => workspace.id === workspaceId)?.role === 'OWNER'
  const done = sent && invited !== null
  // The result takes the place of the form, so the keyboard moves to what is left: the link's Copy button, or Close.
  const result = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (done) (result.current?.querySelector<HTMLElement>('.invite-link button') ?? result.current?.querySelector<HTMLElement>('.invite-done button:last-child'))?.focus()
  }, [done])
  const [another, setAnother] = useState(false)
  if (done) {
    return (
      <div ref={result} className="stack">
        <InviteResult invitation={invited} />
        <div className="row-actions invite-done">
          <Button type="button" variant="secondary" onClick={() => { setSent(false); setAnother(true) }}>{t('admin.invite.another')}</Button>
          <Button type="button" onClick={onClose}>{t('close')}</Button>
        </div>
      </div>
    )
  }
  return (
    <form className="stack invite-form"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        setSent(false)
        // The address stays in the box when the invitation failed, so it can be corrected.
        void onSubmit(email.trim(), role, picked?.id ?? null).then((ok) => {
          if (!ok) return
          setEmail('')
          setTeamId('')
          setSent(true)
        })
      }}
    >
      <Field label={t('invite.email')} hint={t('admin.invite.emailSeen')}>
        <input type="email" required autoFocus={another} value={email} onChange={(event) => { setEmail(event.target.value); setSent(false) }} />
      </Field>
      <Field label={t('invite.role')} hint={isOwner ? undefined : t('admin.invite.roleHint')}>
        <select value={role} onChange={(event) => setRole(event.target.value)}>
          <option value="MEMBER">{t('role.member')}</option>
          {isOwner ? <option value="ADMIN">{t('role.admin')}</option> : null}
          {isOwner ? <option value="OWNER">{t('admin.role.OWNER')}</option> : null}
        </select>
      </Field>
      <Field label={t('invite.team')} hint={t('invite.teamHint')}>
        <select value={picked?.id ?? ''} onChange={(event) => setTeamId(event.target.value)}>
          <option value="">{t('invite.teamNone')}</option>
          {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
      </Field>
      {picked?.description ? <p className="hint team-description">{picked.description}</p> : null}
      {picked ? (
        <div className="invite-team-projects" role="status">
          {teamProjects.isPending ? <p className="hint">{t('loading')}</p> : null}
          {teamProjects.data && withRole.length > 0 ? (
            <>
              <strong>{t('invite.teamProjects', { count: withRole.length })}</strong>
              <p className="hint">{t('invite.teamProjectsBody', { team: picked.name, projects: withRole.map((project) => `${project.name} (${t(`permissions.role.${project.teamRole!}`)})`).join(', ') })}</p>
            </>
          ) : null}
          {teamProjects.data && withRole.length === 0 ? <p className="hint">{t('invite.teamProjectsNone', { team: picked.name })}</p> : null}
        </div>
      ) : null}
      <div className="row-actions invite-done">
        <Button type="button" variant="secondary" onClick={onClose}>{t('invite.cancel')}</Button>
        <Button type="submit">{t('invite.send')}</Button>
      </div>
    </form>
  )
}
