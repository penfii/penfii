import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ProjectPermissions, ProjectRole } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { Button, Select, useConfirm } from '../../design/ui'
import { ResultRow } from '../../design/ResultRow'
import { useSession } from '../identity'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { noAnswer } from '../../ui/lostAnswer'

const ROLES: ProjectRole[] = ['ADMIN', 'EDITOR', 'VIEWER']

type Mode = 'whole' | 'picked'

/** `kept`: the person already had a direct role, which stays; `role` is that role (null: it could not be read). */
type Person = { userId: string; name: string } & ({ state: 'kept'; role: ProjectRole | null; notChanged?: 'lost.done' | 'permissions.fromTeam.changeFailed' } | { state: 'changed' | 'failed' | 'lost' })
type Added = { count: number; people: Person[] }

/** Administration first, so a lower number gives more. */
const rank = (role: ProjectRole) => ROLES.indexOf(role)

/**
 * Invites people from a Team in one of two ways that mean different things. The whole Team is Team-derived
 * access: its current and future members come in with the role chosen here for as long as they are in the Team.
 * Picked members get direct grants of their own that the Team no longer touches.
 */
export function AddFromTeam({
  projectId,
  workspaceTeams,
  data,
  busy,
  run,
}: {
  projectId: string
  workspaceTeams: Array<{ id: string; name: string }>
  data: ProjectPermissions
  busy: boolean
  run: (change: () => Promise<void>) => void
}) {
  const { t } = useI18n()
  const [mode, setMode] = useState<Mode>('whole')
  const [teamId, setTeamId] = useState('')
  const [role, setRole] = useState<ProjectRole>('VIEWER')
  const [picked, setPicked] = useState<Array<{ userId: string; displayName: string }>>([])
  const [result, setResult] = useState<Added | null>(null)
  const queryClient = useQueryClient()
  const me = useSession().data?.id
  const { confirm, dialog } = useConfirm()
  const linked = new Set(data.teams.map((team) => team.teamId))
  // Individual people can be picked from a Team that is linked to the Project; the whole Team can be any Team.
  const choices = mode === 'whole' ? workspaceTeams : workspaceTeams.filter((team) => linked.has(team.id))
  const chosen = choices.some((team) => team.id === teamId) ? teamId : ''
  const roster = useQuery({ ...queries.projectTeamMembers(projectId, chosen), enabled: mode === 'picked' && chosen !== '' })
  const direct = new Set(data.members.map((member) => member.userId))
  const selectable = (roster.data ?? []).filter((member) => !direct.has(member.userId))

  /** Gives a direct role over what was seen; a role somebody else gave meanwhile is kept and shown. */
  async function give(userId: string, name: string, next: ProjectRole, seen: ProjectRole | null): Promise<Person | null> {
    try {
      await api.setProjectGrant(projectId, userId, next, seen)
      return seen === null ? null : { userId, name, state: 'changed' }
    } catch (caught) {
      if (!isApiError(caught) || caught.code !== 'version_conflict') {
        // A change that fails leaves the person with the role that was seen.
        return seen === null ? { userId, name, state: noAnswer(caught) ? 'lost' : 'failed' } : { userId, name, state: 'kept', role: seen, notChanged: noAnswer(caught) ? 'lost.done' : 'permissions.fromTeam.changeFailed' }
      }
      const now = await queryClient.fetchQuery({ ...queries.projectPermissions(projectId), staleTime: 0 }).catch(() => null)
      const member = now?.members.find((item) => item.userId === userId)
      if (now && !member) return { userId, name, state: 'failed' }
      return { userId, name, state: 'kept', role: member?.role ?? null }
    }
  }

  async function applyChosen(person: Person, seen: ProjectRole) {
    // Lowering one's own role is asked first, as elsewhere.
    if (person.userId === me && rank(role) > rank(seen)
      && !(await confirm({ title: t('permissions.lowerOwn.title'), body: t('permissions.lowerOwn.body', { role: t(`permissions.role.${role}`) }), confirmLabel: t('permissions.lowerOwn.confirm'), tone: 'danger' }))) return
    run(async () => {
      const next = await give(person.userId, person.name, role, seen)
      setResult((current) => current && { ...current, people: current.people.map((item) => (item.userId === person.userId && next ? next : item)) })
    })
  }

  return (
    <fieldset className="add-from-team">
      <legend>{t('permissions.fromTeam')}</legend>
      <label>
        <input type="radio" name={`mode-${projectId}`} checked={mode === 'whole'} onChange={() => { setMode('whole'); setPicked([]); setResult(null) }} /> {t('permissions.fromTeam.whole')}
      </label>
      <p className="hint">{t('permissions.fromTeam.wholeHint')}</p>
      <label>
        <input type="radio" name={`mode-${projectId}`} checked={mode === 'picked'} onChange={() => { setMode('picked'); setPicked([]); setResult(null) }} /> {t('permissions.fromTeam.picked')}
      </label>
      <p className="hint">{t('permissions.fromTeam.pickedHint')}</p>
      <div className="row-actions">
        <Select aria-label={t('permissions.fromTeam.team')} value={chosen} onChange={(event) => { setTeamId(event.target.value); setPicked([]); setResult(null) }}>
          <option value="">—</option>
          {choices.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </Select>
        <Select aria-label={t('permissions.fromTeam.role')} value={role} onChange={(event) => setRole(event.target.value as ProjectRole)}>
          {ROLES.map((item) => <option key={item} value={item}>{t(`permissions.role.${item}`)}</option>)}
        </Select>
      </div>
      {mode === 'picked' && chosen !== '' ? (
        <ul className="plain-list">
          {roster.data && selectable.length === 0 ? <li className="hint">{t('permissions.fromTeam.none')}</li> : null}
          {selectable.map((member) => (
            <li key={member.userId}>
              <label>
                <input
                  type="checkbox"
                  checked={picked.some((item) => item.userId === member.userId)}
                  onChange={(event) => setPicked((current) => (event.target.checked ? [...current, member] : current.filter((item) => item.userId !== member.userId)))}
                />{' '}
                {member.displayName}
              </label>
            </li>
          ))}
        </ul>
      ) : null}
      {mode === 'whole' ? (
        <Button
          variant="secondary"
          disabled={busy || chosen === ''}
          onClick={() => {
            const team = chosen
            // What this screen shows of the Team's participation; none for a Team that is not linked yet.
            const seen = data.teams.find((item) => item.teamId === team)?.role ?? null
            // A Team that is not linked yet is linked first; the role is then the Team's participation.
            run(async () => {
              if (!linked.has(team)) await api.linkProjectTeam(projectId, team)
              await api.setProjectTeamRole(projectId, team, role, seen)
            })
            setTeamId('')
          }}
        >
          {t('permissions.fromTeam.inviteWhole')}
        </Button>
      ) : (
        <Button
          variant="secondary"
          disabled={busy || chosen === '' || picked.length === 0}
          onClick={() => {
            const people = picked
            const shown = new Set(roster.data?.map((member) => member.userId))
            setResult(null)
            // Every person has their own result: one who cannot be added does not stop the others.
            run(async () => {
              const done: Added = { count: 0, people: [] }
              for (const member of people) {
                // Everyone picked has a result, also somebody who got a direct role after being picked.
                const held = data.members.find((item) => item.userId === member.userId)
                const outcome: Person | null = held
                  ? { userId: member.userId, name: member.displayName, state: 'kept', role: held.role as ProjectRole }
                  // Somebody who left the Team since is no longer shown: not sent.
                  : shown.has(member.userId) ? await give(member.userId, member.displayName, role, null) : { userId: member.userId, name: member.displayName, state: 'failed' }
                if (outcome) done.people.push(outcome)
                else done.count += 1
              }
              setResult(done)
            })
            setPicked([])
          }}
        >
          {t('permissions.fromTeam.addPicked')}
        </Button>
      )}
      {result ? (
        <div role="status">
          <p>{t('permissions.fromTeam.added', { count: result.count })}</p>
          {result.people.length > 0 ? (
            <ul className="plain-list">
              {result.people.map((person) => {
                const seen = person.state === 'kept' ? person.role : null
                return (
                  <ResultRow
                    key={person.userId}
                    tone={person.state === 'changed' ? 'done' : person.state === 'lost' ? 'failed' : person.state}
                    name={person.name}
                    action={seen ? <Button type="button" variant="secondary" disabled={busy} aria-label={`${t('permissions.fromTeam.useChosen')}: ${person.name}`} onClick={() => void applyChosen(person, seen)}>{t('permissions.fromTeam.useChosen')}</Button> : null}
                  >
                    <span className={person.state === 'failed' || person.state === 'lost' ? 'form-error' : 'hint'}>
                      {person.state === 'kept' ? (person.role ? t('permissions.fromTeam.kept', { role: t(`permissions.role.${person.role}`) }) : t('permissions.fromTeam.keptUnknown'))
                        : person.state === 'changed' ? t('permissions.fromTeam.changed') : t(person.state === 'lost' ? 'lost.done' : 'permissions.fromTeam.failed')}
                    </span>
                    {person.state === 'kept' && person.notChanged ? <span className="form-error">{t(person.notChanged)}</span> : null}
                  </ResultRow>
                )
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
      {dialog}
    </fieldset>
  )
}
