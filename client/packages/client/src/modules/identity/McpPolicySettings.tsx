import { useEffect, useState, type ReactNode } from 'react'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { QueryError, lostRead } from '../../ui/QueryError'
import { isApiError, type McpPolicy, type McpPolicyInput } from '@penfii/api-client'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { useReauth } from './reauth'
import { Button } from '../../design/ui'
import { noAnswer } from '../../ui/lostAnswer'

const FLAGS: { key: keyof McpPolicyInput; label: MessageKey }[] = [
  { key: 'mcpEnabled', label: 'mcpPolicy.enabled' },
  { key: 'allowWrite', label: 'mcpPolicy.write' },
  { key: 'allowDestructive', label: 'mcpPolicy.destructive' },
  { key: 'allowAdministrative', label: 'mcpPolicy.administrative' },
]

/** The checkboxes, and the stored policy they started from. */
type Draft = { workspaceId: string; version: number; base: McpPolicyInput; values: McpPolicyInput }

function draftOf(policy: McpPolicy): Draft {
  const { workspaceId, version, mcpEnabled, allowWrite, allowDestructive, allowAdministrative } = policy
  const values = { mcpEnabled, allowWrite, allowDestructive, allowAdministrative }
  return { workspaceId, version, base: values, values }
}

const edited = (draft: Draft) => FLAGS.some(({ key }) => draft.values[key] !== draft.base[key])

/**
 * Workspace MCP Policy: a switch per class of MCP capability. It can only restrict; it does not
 * grant anything. Everyone in the Workspace can read it, owners and admins can change it.
 */
export function McpPolicySettings({ workspaceId, whenOff }: { workspaceId: string; /** Shown once the server has said MCP is not offered, so a page made for this policy is not left blank. */ whenOff?: ReactNode }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const info = useQuery({ ...queries.serverInfo(), retry: false })
  const enabled = Array.isArray(info.data?.features) && info.data.features.includes('mcp')
  const policy = useQuery({ ...queries.mcpPolicy(workspaceId), enabled })
  const workspaces = useQuery(queries.workspaces())
  const role = workspaces.data?.find((workspace) => workspace.id === workspaceId)?.role
  const canEdit = role === 'OWNER' || role === 'ADMIN'
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const { run, dialog } = useReauth()

  const [conflict, setConflict] = useState(false)

  // A newer policy replaces the checkboxes only while nobody has changed them.
  useEffect(() => {
    const data = policy.data
    if (data) setDraft((current) => (current && current.workspaceId === data.workspaceId && edited(current) ? current : draftOf(data)))
  }, [policy.data])

  if (lostRead(info)) return <QueryError query={info} compact />
  if (!enabled && !info.isPending) return whenOff ?? null
  if (lostRead(policy)) return <QueryError query={policy} compact />
  // The checkboxes are a copy of what was read: with nothing held (refused, or being read again after it), none is shown.
  if (!enabled || !draft || !policy.data) return null
  const current = draft

  async function save() {
    setError(null)
    setSaved(false)
    setConflict(false)
    try {
      const updated = await run(() => api.setMcpPolicy(workspaceId, { ...current.values, expectedVersion: current.version }))
      if (!updated) return
      setSaved(true)
      setDraft(draftOf(updated))
      queryClient.setQueryData(queryKeys.mcpPolicy(workspaceId), updated)
    } catch (cause) {
      if (!isApiError(cause) || cause.code !== 'version_conflict') {
        setError(t(noAnswer(cause) ? 'lost.done' : 'error.generic'))
        return
      }
      // Keep the checkboxes, on top of the policy that is stored now: saving again is then a deliberate replacement.
      const latest = (await policy.refetch()).data
      if (latest) setDraft({ ...draftOf(latest), values: current.values })
      setConflict(true)
    }
  }

  return (
    <section className="card settings-card">
      {canEdit && edited(current) ? <ShortLeaveGuard active /> : null}
      <h2>{t('mcpPolicy.title')}</h2>
      <p className="field-hint">{t('mcpPolicy.lead')}</p>
      {policy.data.isDefault ? <p className="field-hint">{t('mcpPolicy.isDefault')}</p> : null}
      <ul className="plain-list">
        {FLAGS.map((flag) => (
          <li key={flag.key}>
            <label className="check-line">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={current.values[flag.key]}
                onChange={(event) => setDraft({ ...current, values: { ...current.values, [flag.key]: event.target.checked } })}
              />
              {t(flag.label)}
            </label>
          </li>
        ))}
      </ul>
      {dialog}
      {error ? <p className="form-error">{error}</p> : null}
      {conflict ? (
        <>
          <p className="form-error" role="alert">{t('mcpPolicy.conflict')}</p>
          <Button type="button" variant="secondary" onClick={() => { setDraft(draftOf(policy.data)); setConflict(false) }}>{t('mcpPolicy.showCurrent')}</Button>
        </>
      ) : null}
      {saved ? <p>{t('account.saved')}</p> : null}
      {canEdit ? (
        <Button type="button" onClick={() => void save()}>{t('account.save')}</Button>
      ) : (
        <p className="field-hint">{t('mcpPolicy.readOnly')}</p>
      )}
    </section>
  )
}
