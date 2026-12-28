import { isApiError } from '@penfii/api-client'
import { useReadFields } from '../../app/useReadFields'
import { ConflictNote } from '../../design/ConflictNote'
import './adminLayout.css'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { useRef, useState } from 'react'
import { useAdminAction } from './useAdminAction'
import { QueryError } from '../../ui/QueryError'
import { NavLink } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Workspace } from '@penfii/contracts'
import { api } from '../../api'
import { Button, EmptyState, Field } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { AuditSection } from './AuditSection'
import { TicketFieldsSection } from './TicketFieldsSection'
import { InvitationsSection } from './InvitationsSection'
import { MembersSection } from './MembersSection'
import { ProjectsWithoutAdminSection } from './ProjectsWithoutAdminSection'
import { ChannelsWithoutManagerSection } from './ChannelsWithoutManagerSection'
import { DocsWithoutManagerSection } from './DocsWithoutManagerSection'
import { TeamMembersSection } from './TeamMembersSection'
import { McpPolicySettings } from '../identity'
import { StorageCard } from './StorageCard'
import { ADMIN_SECTIONS, adminSectionLabel, adminSectionPath, type AdminSection } from './adminSections'
import { focusFirstOver } from '../../ui/countedInput'
import { LABEL_MAX } from '../../ui/labelRule'

/** True for the roles that manage a Workspace. */
export function canAdminister(role: string | undefined): role is 'OWNER' | 'ADMIN' {
  return role === 'OWNER' || role === 'ADMIN'
}

/**
 * One page of Workspace administration (information, members, Team members, invitations, recovery,
 * integrations, audit log), under the Workspace's name so it is clear which one is being managed. Owners and admins only; the
 * server decides what each role may do, so these sections only hide the controls that role would be
 * refused.
 */
export function WorkspaceAdmin({ workspaceId, section = 'general', embedded = false }: { workspaceId: string; section?: AdminSection; /** Shown inside the settings modal, whose category list already names the sections. */ embedded?: boolean }) {
  const { t } = useI18n()
  const workspaces = useQuery(queries.workspaces())
  if (workspaces.isPending) return <p className="hint" role="status">{t('loading')}</p>
  // With what was read before, a failed read keeps the page and what is typed on it.
  if (workspaces.isError && !workspaces.data) return <QueryError query={workspaces} />
  const workspace = workspaces.data?.find((item) => item.id === workspaceId)
  const role = workspace?.role
  if (!workspace || !canAdminister(role)) return <EmptyState title={t('admin.noAccess.title')} body={t('admin.noAccess.body')} />
  return (
    <section className="workspace-admin" aria-labelledby="workspace-admin-title">
      <h1 id="workspace-admin-title">{t('admin.pageTitle', { name: workspace.name })}</h1>
      <p className="field-hint admin-lead">{t('admin.lead')}</p>
      {embedded ? null : (
        <nav className="admin-subnav" aria-label={t('admin.sections')}>
          {ADMIN_SECTIONS.map((id) => (
            <NavLink key={id} end to={`/w/${workspaceId}/settings${adminSectionPath(id)}`}>{t(adminSectionLabel(id))}</NavLink>
          ))}
        </nav>
      )}
      {section === 'general' ? (
        <>
          <WorkspaceFields workspace={workspace} />
          <StorageCard workspaceId={workspaceId} />
        </>
      ) : null}
      {section === 'members' ? <MembersSection workspaceId={workspaceId} viewerRole={role} /> : null}
      {section === 'teams' ? <TeamMembersSection workspaceId={workspaceId} /> : null}
      {section === 'invitations' ? <InvitationsSection workspaceId={workspaceId} viewerRole={role} /> : null}
      {section === 'recovery' ? (
        <>
          <p className="field-hint">{t('admin.recovery.lead')}</p>
          <ProjectsWithoutAdminSection workspaceId={workspaceId} />
          <ChannelsWithoutManagerSection workspaceId={workspaceId} />
          <DocsWithoutManagerSection workspaceId={workspaceId} />
        </>
      ) : null}
      {section === 'integrations' ? <McpPolicySettings workspaceId={workspaceId} whenOff={<p className="hint" role="status">{t('admin.integrations.off')}</p>} /> : null}
      {section === 'audit' ? <AuditSection workspaceId={workspaceId} /> : null}
      {section === 'ticketFields' ? <TicketFieldsSection workspaceId={workspaceId} /> : null}
    </section>
  )
}

function WorkspaceFields({ workspace }: { workspace: Workspace }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const zones = Intl.supportedValuesOf('timeZone')
  const fields = useReadFields({ name: workspace.name, timeZone: workspace.timeZone }, (key, value) => (key === 'name' ? value.trim() : value))
  const { name, timeZone } = fields.draft
  const clashing = fields.clashes.length > 0
  const [saved, setSaved] = useState(false)
  const { perform, busy, error, dialog } = useAdminAction()
  const form = useRef<HTMLFormElement>(null)
  /** The choice takes the note away: the keyboard goes back to the field it was about. */
  function chosen(choose: () => void) {
    const field = fields.clashes[0] === 'name' ? 'input' : 'select'
    choose()
    form.current?.querySelector<HTMLElement>(field)?.focus()
  }
  async function save() {
    if (busy || clashing || !name.trim() || fields.changed.length === 0) return
    setSaved(false)
    // Only what was changed goes, each with the value it was changed from.
    const changes = (key: 'name' | 'timeZone') => fields.changed.includes(key)
    const sent = {
      ...(changes('name') ? { name: name.trim() } : {}),
      ...(changes('timeZone') ? { timeZone } : {}),
    }
    const body = {
      ...sent,
      expected: { ...(changes('name') ? { name: fields.read.name } : {}), ...(changes('timeZone') ? { timeZone: fields.read.timeZone } : {}) },
    }
    let refused = false
    // The same way every administrative call runs: a recent sign-in when the server asks, a readable failure, the lists read again.
    const done = await perform(
      () => api.updateWorkspace(workspace.id, body).catch((caught: unknown) => {
        if (!isApiError(caught) || caught.code !== 'version_conflict') throw caught
        refused = true
      }),
      () => queryClient.invalidateQueries({ queryKey: queryKeys.workspaces }),
    )
    if (refused) fields.refuse()
    else if (done) fields.settle(sent)
    setSaved(done && !refused)
  }
  // One note with one choice, directly under the first field it is about (board E3).
  const note = clashing ? (
    <ConflictNote
      items={fields.clashes.map((key) => ({ key, label: t(key === 'name' ? 'admin.workspace.name' : 'admin.workspace.timeZone'), mine: fields.draft[key], latest: workspace[key] }))}
      onLatest={() => chosen(fields.useLatest)}
      onMine={() => chosen(fields.keepMine)}
    />
  ) : null
  return (
    <form ref={form} className="card settings-card stack" onSubmit={(event) => { event.preventDefault(); if (!focusFirstOver(event.currentTarget)) void save() }}>
      {fields.changed.length > 0 ? <ShortLeaveGuard active /> : null}
      <h2>{t('admin.workspace.title')}</h2>
      <Field label={t('admin.workspace.name')} limit={{ value: name, max: LABEL_MAX }}>
        <input aria-label={t('admin.workspace.name')} value={name} onChange={(event) => fields.set('name', event.target.value)} />
      </Field>
      {fields.clashes[0] === 'name' ? note : null}
      <Field label={t('admin.workspace.timeZone')}>
        <select aria-label={t('admin.workspace.timeZone')} value={timeZone} onChange={(event) => fields.set('timeZone', event.target.value)}>
          {zones.includes(timeZone) ? null : <option value={timeZone}>{timeZone}</option>}
          {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
        </select>
      </Field>
      {fields.clashes[0] === 'timeZone' ? note : null}
      {error ? <p className="field-error" role="alert">{error}</p> : null}
      {fields.unexplained && !busy && !error ? <p className="field-error" role="alert">{t('error.generic')}</p> : null}
      {clashing ? <p className="field-error" role="alert">{t('profile.conflict.notSaved')}</p> : null}
      {saved && fields.changed.length === 0 ? <p className="hint" role="status">{t('admin.workspace.saved')}</p> : null}
      <Button type="submit" disabled={busy || clashing || !name.trim() || fields.changed.length === 0}>{t('admin.workspace.save')}</Button>
      {dialog}
    </form>
  )
}
