import { CountedInput, focusFirstOver } from '../../ui/countedInput'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import type { LabelGroup, LabelSelection, TicketLabel } from '@penfii/contracts'
import { api } from '../../api'
import { ActionMenu } from '../../design/ActionMenu'
import { Button, Dialog, Select, useConfirm } from '../../design/ui'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { TICKET_PANEL } from './panelParam'
import { errorCode, errorDetails } from './ticketModel'
import { ReadOnlyBadge } from './ReadOnlyBadge'
import { LABEL_NAME_MAX } from '../../ui/fieldLimits'
import { QueryError, failedOf } from '../../ui/QueryError'
import { noAnswer, useRetryKey } from '../../ui/lostAnswer'


export type GroupConflict = { ticketId: string; key: string; title: string; labelIds: string[] }

/** What a refused conversion or move says: the Tickets that hold two labels of the group, and whether others cannot be shown. */
export function readConflict(cause: unknown): { groupName: string; conflicts: GroupConflict[]; blocked: boolean } | null {
  if (errorCode(cause) !== 'label_group_conflict') return null
  const details = errorDetails(cause)
  return {
    groupName: typeof details.groupName === 'string' ? details.groupName : '',
    conflicts: Array.isArray(details.conflicts) ? (details.conflicts as GroupConflict[]) : [],
    blocked: details.blocked === true,
  }
}

function failureKey(cause: unknown): MessageKey {
  const code = errorCode(cause)
  if (code === 'label_group_name_taken') return 'labelGroups.error.name'
  if (code === 'label_group_limit') return 'labelGroups.error.limit'
  if (code === 'version_conflict') return 'labelGroups.error.version'
  if (code === 'not_found') return 'labelGroups.error.gone'
  if (code === 'forbidden') return 'labelGroups.error.forbidden'
  return 'labelGroups.error.save'
}

/**
 * Labels and their groups of a Project (PFI-169): create, rename, order and delete groups, choose whether a Ticket may
 * hold one label of a group or several, and move labels between groups. Anyone who may edit the Project may change them.
 */
export function LabelsCard(props: Parameters<typeof LabelsCardBody>[0]) {
  // The screen's texts are a catalog part (`templates`): nothing is drawn until they are in.
  return <CatalogPart name="templates"><LabelsCardBody {...props} /></CatalogPart>
}

function LabelsCardBody({ workspaceId, projectId, canEdit, readOnly = false }: { workspaceId: string; projectId: string; canEdit: boolean; readOnly?: boolean }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const labels = useQuery(queries.projectLabels(projectId))
  const groups = useQuery(queries.labelGroups(projectId))
  const [error, setError] = useState<MessageKey | null>(null)
  const [conflict, setConflict] = useState<{ groupName: string; conflicts: GroupConflict[]; blocked: boolean; retry: () => Promise<void> } | null>(null)
  const [newName, setNewName] = useState('')
  const { keyFor, forget } = useRetryKey()
  const [newSelection, setNewSelection] = useState<LabelSelection>('MULTIPLE')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const { confirm, dialog: confirmDialog } = useConfirm()
  const reload = () => Promise.all([queryClient.invalidateQueries({ queryKey: queryKeys.labelGroups(projectId) }), queryClient.invalidateQueries({ queryKey: queryKeys.projectLabels(projectId) })])

  /** Runs one change; a refusal because Tickets would hold two labels of a single group opens the list to settle. */
  async function attempt(change: () => Promise<unknown>, lost: 'lost.done' | 'lost.again' = 'lost.done'): Promise<boolean> {
    setError(null)
    let ok = false
    try {
      await change()
      ok = true
      setConflict(null)
    } catch (cause) {
      const found = readConflict(cause)
      if (found) setConflict({ ...found, retry: () => run(change) })
      else setError(noAnswer(cause) ? lost : failureKey(cause))
    }
    await reload()
    return ok
  }

  const ordered = [...(groups.data ?? [])].sort((a, b) => a.position - b.position)
  const all = labels.data ?? []
  const inGroup = (group: LabelGroup | null) => all.filter((label) => (label.groupId ?? null) === (group?.id ?? null))

  async function run(change: () => Promise<unknown>) {
    await attempt(change)
  }
  async function addGroup() {
    const name = newName.trim()
    if (!name) return
    const body = { name, selection: newSelection }
    // What was typed stays until the group is made.
    if (!(await attempt(() => api.createLabelGroup(projectId, body, keyFor(body)), 'lost.again'))) return
    forget()
    setNewName('')
  }

  async function removeGroup(group: LabelGroup) {
    const count = inGroup(group).length
    const ok = await confirm({
      title: t('labelGroups.delete.title', { name: group.name }),
      body: t('labelGroups.delete.body', { count: count }),
      confirmLabel: t('labelGroups.delete.confirm'),
      tone: 'danger',
    })
    if (ok) await run(() => api.deleteLabelGroup(group.id, group.version))
  }

  function move(group: LabelGroup, delta: number) {
    const position = Math.max(0, Math.min(ordered.length - 1, group.position + delta))
    return run(() => api.updateLabelGroup(group.id, { expectedVersion: group.version, position }))
  }

  function labelRow(label: TicketLabel) {
    return (
      <li key={label.id} className="label-row">
        <span className="label-name">{label.name}</span>
        {canEdit ? (
          <Select
            aria-label={t('labelGroups.moveLabel', { name: label.name })}
            value={label.groupId ?? ''}
            onChange={(event) => void run(() => api.moveLabel(label.id, event.target.value || null))}
          >
            <option value="">{t('labelGroups.none')}</option>
            {ordered.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </Select>
        ) : null}
      </li>
    )
  }

  return (
    <section className="labels-card" aria-labelledby="labels-card-title">
      <h3 id="labels-card-title">{t('labelGroups.title')}</h3>
      <ReadOnlyBadge readOnly={readOnly} />
      <p className="hint">{t('labelGroups.lead')}</p>
      {error ? <p className="board-error" role="alert">{t(error)}</p> : null}
      {labels.isPending || groups.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {failedOf(labels, groups) ? <QueryError query={failedOf(labels, groups)!} message={t('labelGroups.loadError')} compact /> : null}
      {groups.data && labels.data ? (
        <>
          {ordered.map((group) => (
            <div key={group.id} className="label-group" role="group" aria-label={group.name}>
              <div className="label-group-head">
                {renaming === group.id ? (
                  <form className="stack"
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (focusFirstOver(event.currentTarget)) return
                      const name = renameText.trim()
                      setRenaming(null)
                      if (name && name !== group.name) void run(() => api.updateLabelGroup(group.id, { expectedVersion: group.version, name }))
                    }}
                  >
                    <CountedInput aria-label={t('labelGroups.name')} value={renameText} limit={LABEL_NAME_MAX} autoFocus onChange={(event) => setRenameText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') setRenaming(null) }} />
                    <Button type="submit">{t('labelGroups.rename.save')}</Button>
                  </form>
                ) : (
                  <>
                    <strong>{group.name}</strong>
                    <span className="state-chip">{t(group.selection === 'SINGLE' ? 'labelGroups.single' : 'labelGroups.multiple')}</span>
                  </>
                )}
                {canEdit ? (
                  <ActionMenu
                    label={t('labelGroups.actions', { name: group.name })}
                    items={[
                      { key: 'rename', label: t('labelGroups.rename'), onSelect: () => { setRenameText(group.name); setRenaming(group.id) } },
                      { key: 'selection', label: t(group.selection === 'SINGLE' ? 'labelGroups.toMultiple' : 'labelGroups.toSingle'), onSelect: () => run(() => api.updateLabelGroup(group.id, { expectedVersion: group.version, selection: group.selection === 'SINGLE' ? 'MULTIPLE' : 'SINGLE' })) },
                      { key: 'up', label: t('labelGroups.up'), disabled: group.position === 0, onSelect: () => move(group, -1) },
                      { key: 'down', label: t('labelGroups.down'), disabled: group.position >= ordered.length - 1, onSelect: () => move(group, 1) },
                      { key: 'delete', label: t('labelGroups.delete.confirm'), danger: true, onSelect: () => removeGroup(group) },
                    ]}
                  />
                ) : null}
              </div>
              <ul className="label-list">{inGroup(group).map(labelRow)}</ul>
              {inGroup(group).length === 0 ? <p className="hint">{t('labelGroups.emptyGroup')}</p> : null}
            </div>
          ))}
          <div className="label-group" role="group" aria-label={t('labelGroups.none')}>
            <div className="label-group-head"><strong>{t('labelGroups.none')}</strong></div>
            <ul className="label-list">{inGroup(null).map(labelRow)}</ul>
            {all.length === 0 ? <p className="hint">{t('labelGroups.noLabels')}</p> : null}
          </div>
          {newName.trim() !== '' || (renaming !== null && renameText.trim() !== ((groups.data ?? []).find((group) => group.id === renaming)?.name ?? renameText.trim())) ? <ShortLeaveGuard active /> : null}
          {canEdit ? (
            <form className="label-group-new" onSubmit={(event) => { event.preventDefault(); if (!focusFirstOver(event.currentTarget)) void addGroup() }}>
              <CountedInput aria-label={t('labelGroups.name')} placeholder={t('labelGroups.namePlaceholder')} value={newName} limit={LABEL_NAME_MAX} onChange={(event) => setNewName(event.target.value)} />
              <Select aria-label={t('labelGroups.selection')} value={newSelection} onChange={(event) => setNewSelection(event.target.value as LabelSelection)}>
                <option value="MULTIPLE">{t('labelGroups.multiple')}</option>
                <option value="SINGLE">{t('labelGroups.single')}</option>
              </Select>
              <Button type="submit" variant="secondary" disabled={!newName.trim()}>+ {t('labelGroups.new')}</Button>
            </form>
          ) : null}
        </>
      ) : null}
      {conflict ? <ConflictDialog openHref={(ticketId) => `/w/${workspaceId}/projects/${projectId}/work?panel=${TICKET_PANEL}:${ticketId}`} labels={all} conflict={conflict} onClose={() => setConflict(null)} onResolved={() => void reload()} /> : null}
      {confirmDialog}
    </section>
  )
}

/**
 * Tickets that hold two labels of the group: each is settled by choosing the one to keep, as an ordinary ticket edit
 * (checked against its revision). Nothing was changed by the refused request; once the list is empty it is tried again.
 */
function ConflictDialog({
  openHref,
  labels,
  conflict,
  onClose,
  onResolved,
}: {
  openHref: (ticketId: string) => string
  labels: TicketLabel[]
  conflict: { groupName: string; conflicts: GroupConflict[]; blocked: boolean; retry: () => Promise<void> }
  onClose: () => void
  onResolved: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(() => conflict.conflicts)
  const [choice, setChoice] = useState<Record<string, string>>({})
  const [failed, setFailed] = useState<Record<string, MessageKey>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const names = new Map(labels.map((label) => [label.id, label.name]))

  async function settle(item: GroupConflict) {
    const keep = choice[item.ticketId] ?? item.labelIds[0]
    if (!keep || busy) return
    setBusy(item.ticketId)
    setFailed((current) => { const { [item.ticketId]: _removed, ...rest } = current; return rest })
    try {
      const ticket = await api.getTicket(item.ticketId)
      const next = ticket.labels.map((label) => label.id).filter((id) => id === keep || !item.labelIds.includes(id))
      await api.updateTicket(item.ticketId, { expectedRevision: ticket.revisionNo, labelIds: next }, newIdempotencyKey())
      setOpen((current) => current.filter((entry) => entry.ticketId !== item.ticketId))
      onResolved()
    } catch (cause) {
      setFailed((current) => ({ ...current, [item.ticketId]: noAnswer(cause) ? 'lost.done' : 'labelGroups.conflict.failed' }))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open title={t('labelGroups.conflict.title', { name: conflict.groupName })} onClose={onClose} size="lg">
      <p>{t('labelGroups.conflict.lead')}</p>
      {conflict.blocked ? <p className="board-error" role="alert">{t('labelGroups.conflict.blocked')}</p> : null}
      <ul className="conflict-list">
        {open.map((item) => (
          <li key={item.ticketId} className="conflict-row">
            <div>
              <small className="ticket-key">{item.key}</small> {item.title}
              <div className="hint">{item.labelIds.map((id) => names.get(id) ?? '').join(', ')}</div>
            </div>
            <Select aria-label={t('labelGroups.conflict.keep', { key: item.key })} value={choice[item.ticketId] ?? item.labelIds[0] ?? ''} onChange={(event) => setChoice((current) => ({ ...current, [item.ticketId]: event.target.value }))}>
              {item.labelIds.map((id) => <option key={id} value={id}>{names.get(id) ?? ''}</option>)}
            </Select>
            <Button type="button" variant="secondary" disabled={busy !== null} onClick={() => void settle(item)}>{t('labelGroups.conflict.apply')}</Button>
            <a className="btn btn-secondary" href={openHref(item.ticketId)} target="_blank" rel="noreferrer">{t('labelGroups.conflict.open')}</a>
            {failed[item.ticketId] ? <p className="board-error" role="alert">{t(failed[item.ticketId]!)}</p> : null}
          </li>
        ))}
      </ul>
      <div className="dialog-actions">
        <Button type="button" variant="secondary" onClick={onClose}>{t('close')}</Button>
        <Button type="button" disabled={open.length > 0} onClick={() => void conflict.retry()}>{t('labelGroups.conflict.retry')}</Button>
      </div>
    </Dialog>
  )
}
