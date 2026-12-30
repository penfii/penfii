import { useRef, useState, type ComponentProps } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Team, TeamRole, WorkspacePerson } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { Button, Dialog, Field, Select, useConfirm } from '../../design/ui'
import { ResultRow } from '../../design/ResultRow'
import { useSession } from '../identity'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { TEAM_ROLES } from './TeamMembersPanel'
import { refreshTeamData } from './teamState'
import { noAnswer } from '../../ui/lostAnswer'

/** `kept`: somebody else put the person in first; `role` is the one they have now (null: it could not be read).
 *  `notChanged`: why changing it to the chosen role failed. */
type Outcome = { state: 'added' | 'changed' | 'skipped' } | { state: 'kept'; role: TeamRole | null; notChanged?: string | null } | { state: 'failed'; reason: string | null }

/**
 * Adds the selected people to one Team, one by one with the existing per-member call. Each person has
 * their own result; a failure does not undo the others and can be retried. Not all-or-nothing.
 */
export function BatchAssignDialog(props: ComponentProps<typeof Opening>) {
  // Every opening is a component of its own: a run still under way when it closed writes into nothing shown.
  const [opening, setOpening] = useState({ open: props.open, number: 0 })
  if (opening.open !== props.open) setOpening({ open: props.open, number: props.open ? opening.number + 1 : opening.number })
  return <Opening key={opening.number} {...props} />
}

function Opening({ open, workspaceId, people, teams, onClose, onDone }: {
  open: boolean
  workspaceId: string
  people: WorkspacePerson[]
  teams: Team[]
  onClose: () => void
  onDone: () => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [teamId, setTeamId] = useState('')
  // The Team of the run: retrying and changing a role go there, whatever happens to the list meanwhile.
  const [ran, setRan] = useState<Team | null>(null)
  const [role, setRole] = useState<TeamRole>('MEMBER')
  const [results, setResults] = useState<Record<string, Outcome>>({})
  const [running, setRunning] = useState(false)
  // The first Team shown is held as the choice, so a list read again does not choose another one by itself.
  if (open && teamId === '' && teams[0]) setTeamId(teams[0].id)
  const team = ran ?? teams.find((item) => item.id === teamId)
  // A Team that left the list (archived, or no longer mine to manage) takes nothing more.
  const listed = team !== undefined && teams.some((item) => item.id === team.id)
  const projects = useQuery({ ...queries.teamProjects(workspaceId, team?.id ?? ''), enabled: open && Boolean(team) })
  const withRole = (projects.data ?? []).filter((project) => project.teamRole !== null)
  const started = Object.keys(results).length > 0
  const me = useSession().data?.id
  const { confirm, dialog } = useConfirm()
  // A run goes on after closing; what it ends with no longer concerns the page's selection.
  const closed = useRef(false)

  /** Why it failed; null when no answer came at all. */
  function reasonOf(caught: unknown): string | null {
    if (noAnswer(caught) || !isApiError(caught)) return null
    if (isApiError(caught) && caught.code === 'team_archived') return t('batch.reason.archived')
    if (isApiError(caught) && caught.status === 403) return t('batch.reason.forbidden')
    if (isApiError(caught) && caught.status === 404) return t('batch.reason.disabled')
    return t('batch.reason.generic')
  }

  async function run(only?: string[]) {
    if (!team || !listed || running) return
    setRan(team)
    setRunning(true)
    const next = { ...results }
    for (const person of people) {
      if (only && !only.includes(person.userId)) continue
      // Without an answer the person may have been added all the same: asking again tells, so it is not skipped.
      const before = results[person.userId]
      const unanswered = before?.state === 'failed' && before.reason === null
      if (!unanswered && person.teams.some((item) => item.id === team.id)) {
        next[person.userId] = { state: 'skipped' }
        setResults({ ...next })
        continue
      }
      next[person.userId] = await put(team.id, person.userId, null, unanswered)
      setResults({ ...next })
    }
    setRunning(false)
    await refreshTeamData(queryClient, workspaceId)
    if (!closed.current) onDone()
  }

  /** Adds the person, or changes the role they were seen with; a role given by somebody else meanwhile is kept. A change
   *  that fails leaves the person in the Team with that role, and says so. */
  async function put(into: string, userId: string, seen: TeamRole | null, unanswered = false): Promise<Outcome> {
    try {
      await api.addTeamMember(workspaceId, into, userId, role, seen)
      return { state: seen === null ? 'added' : 'changed' }
    } catch (caught) {
      if (!isApiError(caught) || caught.code !== 'version_conflict') {
        return seen === null ? { state: 'failed', reason: reasonOf(caught) } : { state: 'kept', role: seen, notChanged: reasonOf(caught) }
      }
      const members = await api.listTeamMembers(workspaceId, into).catch(() => null)
      const now = members?.find((member) => member.userId === userId)
      // Gone again since: nothing to keep, so it is one to try again.
      if (members && !now) return { state: 'failed', reason: t('batch.reason.generic') }
      // The request that got no answer did arrive.
      if (unanswered && now?.role === role) return { state: seen === null ? 'added' : 'changed' }
      return { state: 'kept', role: now ? (now.role as TeamRole) : null }
    }
  }

  async function applyChosen(userId: string, seen: TeamRole) {
    if (!team || !listed || running) return
    // Lowering one's own role is asked first, as elsewhere.
    if (userId === me && seen === 'MANAGER' && role === 'MEMBER'
      && !(await confirm({ title: t('batch.lowerOwn.title'), body: t('batch.lowerOwn.body', { team: team.name }), confirmLabel: t('batch.lowerOwn.confirm'), tone: 'danger' }))) return
    setRunning(true)
    const before = results[userId]
    const outcome = await put(team.id, userId, seen, before?.state === 'kept' && before.notChanged === null)
    setResults((current) => ({ ...current, [userId]: outcome }))
    setRunning(false)
    await refreshTeamData(queryClient, workspaceId)
    if (!closed.current) onDone()
  }

  const count = (...states: Outcome['state'][]) => Object.values(results).filter((outcome) => states.includes(outcome.state)).length
  const failedIds = Object.entries(results).filter(([, outcome]) => outcome.state === 'failed').map(([id]) => id)
  const unknown = Object.values(results).filter((outcome) => outcome.state === 'failed' && outcome.reason === null).length
  function close() {
    closed.current = true
    onClose()
  }

  return (
    <Dialog open={open} title={t('batch.title', { count: people.length })} onClose={close} presentation="full">
      {teams.length === 0 && !started ? <p className="hint">{t('batch.noTeams')}</p> : (
        <>
          <Field label={t('batch.team')}>
            <Select value={team?.id ?? ''} disabled={started || running} onChange={(event) => setTeamId(event.target.value)}>
              {team ? null : <option value="">{t('teams.addTo.choose')}</option>}
              {team && !listed ? <option value={team.id}>{team.name}</option> : null}
              {teams.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          {team?.description ? <p className="hint team-description">{team.description}</p> : null}
          <Field label={t('batch.role')}>
            <Select value={role} disabled={started || running} onChange={(event) => setRole(event.target.value as TeamRole)}>
              {TEAM_ROLES.map((item) => <option key={item} value={item}>{t(`team.role.${item}`)}</option>)}
            </Select>
          </Field>
          <div className="callout" role="status">
            {projects.isPending ? <p className="hint">{t('loading')}</p> : null}
            {projects.data && withRole.length > 0 ? (
              <>
                <strong>{t('batch.projectsTitle', { count: withRole.length })}</strong>
                <p className="hint">{withRole.map((project) => `${project.name} (${t(`permissions.role.${project.teamRole!}`)})`).join(', ')}. {t('batch.projectsNote')}</p>
              </>
            ) : null}
            {projects.data && withRole.length === 0 ? <p className="hint">{t('batch.projectsNone')}</p> : null}
          </div>
          {started && !running ? (
            <p role="status">
              {count('changed') > 0
                ? t('batch.summary.addedAndChanged', { total: Object.keys(results).length, count: count('added'), changed: count('changed') })
                : t('batch.summary.added', { total: Object.keys(results).length, count: count('added') })}
              {count('kept', 'skipped') > 0 ? ` ${t('batch.summary.kept', { count: count('kept', 'skipped') })}` : ''}
              {failedIds.length > unknown ? ` ${t('batch.summary.failed', { count: failedIds.length - unknown })}` : ''}
              {unknown > 0 ? ` ${t('batch.summary.unknown', { count: unknown })}` : ''}
            </p>
          ) : null}
          <ul className="plain-list batch-people">
            {people.map((person) => {
              const outcome = results[person.userId]
              if (!outcome) {
                return (
                  <li key={person.userId} className="batch-person">
                    <span>{person.displayName}</span>
                    {person.teams.some((item) => item.id === team?.id) ? <span className="hint">{t('batch.skipped')}</span> : null}
                  </li>
                )
              }
              const seen = outcome.state === 'kept' ? outcome.role : null
              return (
                <ResultRow
                  key={person.userId}
                  tone={outcome.state === 'failed' ? 'failed' : outcome.state === 'kept' || outcome.state === 'skipped' ? 'kept' : 'done'}
                  name={person.displayName}
                  action={seen && listed ? <Button type="button" variant="secondary" disabled={running} aria-label={`${t('batch.useChosen')}: ${person.displayName}`} onClick={() => void applyChosen(person.userId, seen)}>{t('batch.useChosen')}</Button> : null}
                >
                  <span className={outcome.state === 'failed' ? 'form-error' : 'hint'} role={outcome.state === 'failed' ? 'alert' : undefined}>
                    {outcome.state === 'failed' ? (outcome.reason === null ? t('batch.failedNoAnswer') : t('batch.failed', { reason: outcome.reason }))
                      : outcome.state === 'kept' ? (outcome.role ? t('batch.kept', { role: t(`team.role.${outcome.role}`) }) : t('batch.keptUnknown'))
                        : outcome.state === 'changed' ? t('batch.roleChanged') : outcome.state === 'skipped' ? t('batch.skipped') : t('batch.added')}
                  </span>
                  {outcome.state === 'kept' && outcome.notChanged !== undefined ? <span className="form-error" role="alert">{outcome.notChanged === null ? t('batch.changeFailedNoAnswer') : t('batch.changeFailed', { reason: outcome.notChanged })}</span> : null}
                </ResultRow>
              )
            })}
          </ul>
        </>
      )}
      <div className="dialog-actions">
        <Button type="button" variant="secondary" onClick={close}>{t('batch.close')}</Button>
        {failedIds.length > 0 && !running && listed ? <Button type="button" variant="secondary" onClick={() => void run(failedIds)}>{t('batch.retry', { count: failedIds.length })}</Button> : null}
        {!started && teams.length > 0 ? (
          <Button type="button" disabled={running || !team} onClick={() => void run()}>
            {running ? t('batch.running') : t('batch.run', { count: people.filter((person) => !person.teams.some((item) => item.id === team?.id)).length })}
          </Button>
        ) : null}
      </div>
      {/* A question left unanswered at closing is dropped with it: nothing is sent. */}
      {open ? dialog : null}
    </Dialog>
  )
}
