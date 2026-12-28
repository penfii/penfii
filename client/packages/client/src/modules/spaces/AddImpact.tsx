import { useQuery } from '@tanstack/react-query'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'

/** What adding someone gives them: the roles this Team has in its linked Projects, so a person is not added blind. */
export function AddImpact({ workspaceId, teamId }: { workspaceId: string; teamId: string }) {
  const { t } = useI18n()
  const projects = useQuery(queries.teamProjects(workspaceId, teamId))
  const given = (projects.data ?? []).filter((project) => project.teamRole !== null)
  if (given.length === 0) return null
  const list = given.map((project) => `${project.name} (${t(`permissions.role.${project.teamRole as 'ADMIN' | 'EDITOR' | 'VIEWER'}`)})`).join(', ')
  const admin = given.some((project) => project.teamRole === 'ADMIN')
  return (
    <p className="hint team-add-impact" role="note">
      {t('teams.addImpact', { projects: list })}
      {admin ? ` ${t('teams.addImpact.admin')}` : ''}
    </p>
  )
}
