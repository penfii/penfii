import { isApiError } from '@penfii/api-client'
import { ChosenSelect } from '../../design/ChosenSelect'
import { useFocusStays } from '../../design/useFocusStays'
import { activeTeams } from '../spaces/teamState'
import { GearIcon } from '../../design/icons'
import { Link } from 'react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { PermissionMember, ProjectPermissions, ProjectRole, WorkflowState } from '@penfii/contracts'
import { api } from '../../api'
import { Button, EmptyState, Select, useConfirm } from '../../design/ui'
import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { ProjectPrivateChannels } from './ProjectPrivateChannels'
import { TrashSection } from '../admin/TrashSection'
import { ProjectLifecycleCard } from '../spaces/ProjectLifecycleCard'
import { isArchived } from '../spaces/lifecycle'
import { PersonPicker } from '../spaces/PersonPicker'
import { AddFromTeam } from './AddFromTeam'
import { CalendarSection, EstimateUnitSection } from '../work/ProjectPlanSettings'
import { ProjectAutomationCard } from '../automation/ProjectAutomationCard'
import { WorkflowIcon } from '../work/workflowUi'
import { LabelsCard } from '../work/LabelsCard'
import { TicketTemplatesCard } from '../work/TicketTemplatesCard'
import { QueryError, lostRead } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

/**
 * Whether the person is a Project admin. The Board's `canManageWorkflow` is false for everyone while the Project is archived
 * (nothing can be changed), but its admins still reach the settings to unarchive it and to name people, so the admin
 * flag of the Space decides; the Board's flag stays as the answer while the Space is not loaded.
 */
function managesProject(projects: Array<{ id: string; canManage?: boolean }> | undefined, projectId: string, boardFlag: boolean | undefined): boolean {
  const project = projects?.find((item) => item.id === projectId)
  return project ? project.canManage === true : boardFlag === true
}

/**
 * A link to the Project's settings, for the header of a Project the person takes part in (the header is drawn for nobody
 * else). Everyone taking part may open them; the cards shown there depend on what the person may do (PFI-169).
 */
export function SettingsLink({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  return (
    <Link className="btn icon-outline" to={`/w/${workspaceId}/projects/${projectId}/settings`} title={t('projectSettings.open')}>
      <GearIcon />
      <span className="visually-hidden">{t('projectSettings.open')}</span>
    </Link>
  )
}

/** The Project's settings page. For now it holds Permissions; Workflow stays on the Work screen. */
export function ProjectSettings({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  const board = useQuery(queries.projectBoard(projectId))
  const space = useQuery(queries.space(workspaceId))
  const archived = isArchived(space.data?.projects.find((project) => project.id === projectId))
  if (board.isPending) return <p className="hint" role="status">{t('loading')}</p>
  // A read that fails for a while keeps the cards, and what is typed in them; a refused one has emptied the data.
  if (!board.data) return <EmptyState title={t('projectSettings.title')} body={t('projectSettings.adminOnly')} />
  // Cards are shown by permission: a Project admin sees all, an editor the labels to edit, anyone else the labels to read.
  // `canEdit` is false for everyone while the Project is archived, so its labels are read-only there too.
  if (!managesProject(space.data?.projects, projectId, board.data.canManageWorkflow)) {
    return (
      <div className="project-settings">
        <h2>{t('projectSettings.title')}</h2>
        {archived ? <ArchivedSettingsNote /> : null}
        <div className="project-settings-columns">
          <LabelsCard workspaceId={workspaceId} projectId={projectId} canEdit={board.data.canEdit && !archived} readOnly={archived} />
        </div>
      </div>
    )
  }
  return (
    <div className="project-settings">
      <h2>{t('projectSettings.title')}</h2>
      {archived ? <ArchivedSettingsNote /> : null}
      {/* While archived the Project takes no change of workflow, automation, templates, labels, estimate unit or calendar: shown as they are, not editable. */}
      {/* The two wide cards sit above the columns, not inside them: a column-spanning card made WebKit report empty boxes for the cards below it. */}
      <div className="project-settings-leads" inert={archived}>
        <WorkflowCard workspaceId={workspaceId} projectId={projectId} states={board.data.states} />
        <ProjectAutomationCard workspaceId={workspaceId} projectId={projectId} />
      </div>
      <div className="project-settings-columns">
        <div className="life-frozen" inert={archived}>
          <TicketTemplatesCard projectId={projectId} readOnly={archived} />
          <LabelsCard workspaceId={workspaceId} projectId={projectId} canEdit={!archived} readOnly={archived} />
          <EstimateUnitSection projectId={projectId} unit={board.data.estimateUnit ?? 'NONE'} readOnly={archived} />
          <CalendarSection projectId={projectId} readOnly={archived} />
        </div>
        <Permissions workspaceId={workspaceId} projectId={projectId} />
        <ProjectPrivateChannels workspaceId={workspaceId} projectId={projectId} />
        <TrashSection projectId={projectId} canPurge={board.data.canManageWorkflow} />
        <ProjectLifecycleCard workspaceId={workspaceId} projectId={projectId} />
      </div>
    </div>
  )
}

/** What an admin can and cannot still do while the Project is archived (the access settings stay, so an admin can be named). */
function ArchivedSettingsNote() {
  const { t } = useI18n()
  return (
    <section className="board-note life-settings-note" role="note" aria-label={t('life.badge.archived')}>
      <strong>{t('life.settings.archivedNote')}</strong>
      <ul>
        <li><strong>{t('life.settings.can')}</strong> {t('life.settings.canList')}</li>
        <li><strong>{t('life.settings.cannot')}</strong> {t('life.settings.cannotList')}</li>
      </ul>
    </section>
  )
}

/** The Workflow is edited in one editor page (PFI-126); this card shows the States and leads there, and back here. */
function WorkflowCard({ workspaceId, projectId, states }: { workspaceId: string; projectId: string; states: WorkflowState[] }) {
  const { t } = useI18n()
  const ordered = [...states].sort((a, b) => a.position - b.position)
  return (
    <section className="workflow-card" aria-labelledby="workflow-card-title">
      <div className="workflow-card-main">
        <h3 id="workflow-card-title"><WorkflowIcon /> {t('workflow.title')}</h3>
        <p className="hint">{t('workflow.settings.lead')}</p>
        <ul className="workflow-card-states" aria-label={t('workflow.title')}>
          {ordered.map((state) => <li key={state.id} className={`state-chip category-${state.category.toLowerCase()}`}>{state.name}</li>)}
        </ul>
      </div>
      <div className="workflow-card-links">
        <Link className="btn btn-secondary workflow-card-open" to={`/w/${workspaceId}/projects/${projectId}/workflow`} state={{ returnTo: `/w/${workspaceId}/projects/${projectId}/settings` }}>
          {t('wfe.summary.edit')} <span aria-hidden="true">→</span>
        </Link>
      </div>
    </section>
  )
}

function describe(value: { canWaiveDependencies: boolean; canManagePins: boolean }, t: ReturnType<typeof useI18n>['t']): string {
  const parts = [
    value.canWaiveDependencies ? t('permissions.cap.dependency_waiver') : null,
    value.canManagePins ? t('permissions.cap.pin_management') : null,
  ].filter((part): part is string => part !== null)
  return parts.length > 0 ? parts.join(', ') : t('permissions.none')
}

type Designation = { canWaiveDependencies: boolean; canManagePins: boolean }

const PROJECT_ROLES: ProjectRole[] = ['ADMIN', 'EDITOR', 'VIEWER']

function Permissions({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const permissions = useQuery(queries.projectPermissions(projectId))
  const space = useQuery(queries.space(workspaceId))
  const [error, setError] = useState('')
  // A saved role can take away the checkbox that has the focus: the focus then stays in the row, on its role.
  const permissionsTable = useFocusStays('tr', 'select')
  // Starts at the least access: giving more is the admin's choice, made in the labelled select (PR-05).
  const [newRole, setNewRole] = useState<ProjectRole>('VIEWER')
  const [teamToLink, setTeamToLink] = useState('')
  const { confirm, dialog: confirmDialog } = useConfirm()
  // A change that takes access away from people says whom first (PR-21); one that gives or keeps access runs at once.
  const removeAccess = async (body: string, change: () => Promise<void>) => {
    if (await confirm({ title: t('permissions.loseAccess.title'), body, confirmLabel: t('permissions.loseAccess.confirm'), tone: 'danger' })) access.mutate(change)
  }
  const changed = async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.projectPermissions(projectId) })
    await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
    // Taking part in the Project decides who counts in its private channels.
    await queryClient.invalidateQueries({ queryKey: queryKeys.projectPrivateChannels(projectId) })
  }
  // Grants, Team links and Team roles: a failure (for example the last admin) shows one message and the list reloads.
  const access = useMutation({
    mutationFn: (change: () => Promise<void>) => change(),
    onMutate: () => setError(''),
    onError: (caught) => setError(t(isApiError(caught) && caught.code === 'version_conflict' ? 'conflict.reloaded' : noAnswer(caught) ? 'lost.done' : 'permissions.accessError')),
    onSettled: changed,
  })
  const designation = useMutation({
    mutationFn: ({ member, next }: { member: PermissionMember; next: Designation }) => api.setDesignation(projectId, member.userId, next),
    onMutate: () => setError(''),
    onError: (caught) => setError(t(noAnswer(caught) ? 'lost.done' : 'permissions.error')),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.projectPermissions(projectId) })
      await queryClient.invalidateQueries({ queryKey: queryKeys.projectPins(projectId) })
    },
  })
  // What the person just chose shows at once; the server's answer replaces it when it arrives.
  const chosen = designation.isPending ? designation.variables : undefined
  if (permissions.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(permissions) || !permissions.data) return <QueryError query={permissions} message={t('permissions.loadError')} compact />
  const data: ProjectPermissions = permissions.data

  return (
    <section className="permissions" aria-labelledby="permissions-title">
      {confirmDialog}
      <h3 id="permissions-title">{t('permissions.title')}</h3>
      <p>{t('permissions.lead')}</p>
      <p className="hint">{t('permissions.directOnly')}</p>
      <table ref={permissionsTable} className="record-table permissions-table">
        <thead>
          <tr>
            <th>{t('permissions.member')}</th>
            <th>{t('permissions.role')}</th>
            {data.capabilities.map((capability) => (
              <th key={capability} title={t(`permissions.cap.${capability}.help`)}>{t(`permissions.cap.${capability}`)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.members.map((member) => (
            <tr key={member.userId}>
              <td>
                {member.displayName}{' '}
                <Button variant="ghost" disabled={access.isPending} aria-label={`${t('permissions.remove')} ${member.displayName}`} onClick={() => void removeAccess(t('permissions.loseAccess.member', { name: member.displayName }), () => api.removeProjectGrant(projectId, member.userId))}>
                  {t('permissions.remove')}
                </Button>
              </td>
              <td>
                <ChosenSelect
                  aria-label={`${member.displayName}: ${t('permissions.role')}`}
                  value={member.role}
                  disabled={access.isPending}
                  holdChosen
                  onChoose={(next) => {
                    const role = next as ProjectRole
                    // The promise ends the hold exactly when the save ends; the refusal is shown once the mutation is not pending (below).
                    return access.mutateAsync(() => api.setProjectGrant(projectId, member.userId, role, member.role)).catch(() => undefined)
                  }}
                >
                  {PROJECT_ROLES.map((role) => <option key={role} value={role}>{t(`permissions.role.${role}`)}</option>)}
                </ChosenSelect>
              </td>
              {data.capabilities.map((capability) => {
                const key = capability === 'dependency_waiver' ? 'canWaiveDependencies' : 'canManagePins'
                const current = { canWaiveDependencies: member.canWaiveDependencies, canManagePins: member.canManagePins }
                const mine = chosen?.member.userId === member.userId
                return (
                  <td key={capability}>
                    {member.designatable ? (
                      <label>
                        <input
                          type="checkbox"
                          checked={mine ? chosen.next[key] : current[key]}
                          disabled={mine}
                          aria-label={`${member.displayName}: ${t(`permissions.cap.${capability}`)}`}
                          onChange={(event) => designation.mutate({ member, next: { ...current, [key]: event.target.checked } })}
                        />
                      </label>
                    ) : (
                      <small className="hint">{member.role === 'ADMIN' ? '✓' : t('permissions.notDesignatable')}</small>
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {/* The role first, then the person it goes to, one under the other (PR-05). */}
      <div className="permissions-add">
        <label className="inline-field">
          <span>{t('permissions.newRole')}</span>
          <Select value={newRole} onChange={(event) => setNewRole(event.target.value as ProjectRole)}>
            {PROJECT_ROLES.map((role) => <option key={role} value={role}>{t(`permissions.role.${role}`)}</option>)}
          </Select>
        </label>
        <PersonPicker
          workspaceId={workspaceId}
          taken={new Set(data.members.map((member) => member.userId))}
          label={t('permissions.addPerson')}
          onPick={(person) => access.mutate(() => api.setProjectGrant(projectId, person.id, newRole, null))}
        />
      </div>
      {error && !access.isPending ? <p className="board-error" role="alert">{error}</p> : null}
      <AddFromTeam projectId={projectId} workspaceTeams={activeTeams(space.data?.teams ?? [])} data={data} busy={access.isPending} run={(change) => access.mutate(change)} />
      <h4>{t('permissions.teams')}</h4>
      <p className="hint">{t('permissions.teamsHint')}</p>
      {data.teams.length === 0 ? <p className="hint">{t('permissions.teamsNone')}</p> : null}
      <ul className="plain-list">
        {data.teams.map((team) => (
          <li key={team.teamId} className="row-actions">
            <span>{team.name}{team.archivedAt ? ` (${t('teams.archivedTag')})` : ''} · {t('permissions.members', { count: team.memberCount })}</span>
            <ChosenSelect
              aria-label={`${team.name}: ${t('permissions.teamRole')}`}
              value={team.role ?? ''}
              disabled={access.isPending}
              onChoose={(next) => {
                const role = next === '' ? null : (next as ProjectRole)
                if (role === null && team.role !== null) void removeAccess(t('permissions.loseAccess.team', { name: team.name, count: team.memberCount }), () => api.setProjectTeamRole(projectId, team.teamId, null, team.role))
                else access.mutate(() => api.setProjectTeamRole(projectId, team.teamId, role, team.role))
              }}
            >
              <option value="">{t('permissions.teamLinkedOnly')}</option>
              {PROJECT_ROLES.map((role) => <option key={role} value={role}>{t(`permissions.role.${role}`)}</option>)}
            </ChosenSelect>
            <Button variant="ghost" disabled={access.isPending} aria-label={`${t('permissions.unlink')} ${team.name}`} onClick={() => {
              const unlink = () => api.unlinkProjectTeam(projectId, team.teamId)
              if (team.role !== null) void removeAccess(t('permissions.loseAccess.team', { name: team.name, count: team.memberCount }), unlink)
              else access.mutate(unlink)
            }}>
              {t('permissions.unlink')}
            </Button>
          </li>
        ))}
      </ul>
      <div className="row-actions">
        <Select aria-label={t('permissions.linkTeam')} value={teamToLink} onChange={(event) => setTeamToLink(event.target.value)}>
          <option value="">—</option>
          {activeTeams(space.data?.teams ?? []).filter((team) => !data.teams.some((linked) => linked.teamId === team.id)).map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </Select>
        <Button variant="secondary" disabled={access.isPending || teamToLink === ''} onClick={() => { access.mutate(() => api.linkProjectTeam(projectId, teamToLink)); setTeamToLink('') }}>
          {t('permissions.link')}
        </Button>
      </div>
      {data.viaGroups.length > 0 ? (
        <>
          <h4>{t('permissions.viaGroups')}</h4>
          <ul>{data.viaGroups.map((group) => <li key={group.groupId}>{group.name} · {group.role} · {t('permissions.members', { count: group.memberCount })}</li>)}</ul>
        </>
      ) : null}
      <h4>{t('permissions.recent')}</h4>
      {data.recentChanges.length === 0 ? (
        <p className="hint">{t('permissions.recentNone')}</p>
      ) : (
        <ul className="permission-log">
          {data.recentChanges.map((change, index) => (
            <li key={`${change.at}:${index}`}>
              <small className="hint">{formatStamp(change.at, locale)}</small>{' '}
              {t('permissions.changeLine', {
                actor: change.actorName ?? '—',
                user: change.userName ?? '—',
                before: describe(change.before, t),
                after: describe(change.after, t),
              })}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
