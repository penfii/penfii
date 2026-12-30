import { useQueries, useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'
import { InfoIcon } from '../../design/icons'
import { useI18n } from '../../i18n/I18nProvider'
import './mcpPolicyNotices.css'

/**
 * Where the person's Workspaces keep AI apps out or let them only read (PFI-361), one line a Workspace. A policy that
 * cannot be read says nothing. It is advice: connecting and disconnecting stay as they are. Texts: the `consent` part.
 */
export function McpPolicyNotices() {
  const { t } = useI18n()
  const workspaces = useQuery(queries.workspaces()).data ?? []
  const policies = useQueries({ queries: workspaces.map((workspace) => queries.mcpPolicy(workspace.id)) })
  const lines = workspaces.flatMap((workspace, index) => {
    const policy = policies[index]
    // A refused or failed read again: what was read before may not hold any more.
    if (!policy?.data || policy.isError) return []
    if (!policy.data.mcpEnabled) return [{ id: workspace.id, blocked: true, text: t('consent.policy.blocked', { workspace: workspace.name }) }]
    return policy.data.allowWrite ? [] : [{ id: workspace.id, blocked: false, text: t('consent.policy.readOnly', { workspace: workspace.name }) }]
  })
  if (lines.length === 0) return null
  return (
    <ul className="plain-list mcp-policy-notices">
      {lines.map((line) => (
        <li key={line.id} className={line.blocked ? 'is-blocked' : undefined}>
          <InfoIcon />
          <span>{line.text}</span>
        </li>
      ))}
    </ul>
  )
}
