import { useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { Button } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'
import { queries } from '../queries'

const PUT_AWAY = 'penfii.teamRoleNote.'

function putAway(projectId: string): boolean {
  try {
    return localStorage.getItem(PUT_AWAY + projectId) === '1'
  } catch {
    return false
  }
}

/**
 * For a Project admin (PR-02): a Team linked to the Project without a role ("linked only") gives its people no access,
 * which is easy to miss after creating a Project with a Team. The Overview says so with the way to give the role, until
 * the Team has one or the admin puts the note away for this Project on this device.
 */
export function TeamRoleNote({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const admin = space.data?.projects.find((project) => project.id === projectId)?.canManage === true
  const [hidden, setHidden] = useState(() => putAway(projectId))
  const permissions = useQuery({ ...queries.projectPermissions(projectId), enabled: admin && !hidden })
  const silent = (permissions.data?.teams ?? []).filter((team) => team.role === null && !team.archivedAt)
  if (!admin || hidden || silent.length === 0) return null
  const teams = silent.map((team) => t('projects.teamRoleNote.team', { name: team.name, count: String(team.memberCount) })).join(', ')
  return (
    <p className="board-note team-role-note" role="note">
      <span>{t('projects.teamRoleNote.body', { teams })}</span>{' '}
      <Link to={`/w/${workspaceId}/projects/${projectId}/settings`}>{t('projects.teamRoleNote.give')}</Link>{' '}
      <Button
        variant="ghost"
        onClick={() => {
          try {
            localStorage.setItem(PUT_AWAY + projectId, '1')
          } catch {
            // Hidden for this visit only.
          }
          setHidden(true)
        }}
      >
        {t('projects.teamRoleNote.dismiss')}
      </Button>
    </p>
  )
}
