import { focusFirstOver } from '../../ui/countedInput'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey, type TicketTemplateBody } from '@penfii/api-client'
import type { TicketTemplate } from '@penfii/contracts'
import { api } from '../../api'
import { ActionMenu } from '../../design/ActionMenu'
import { MultiSelect } from '../../design/MultiSelect'
import { Button, Dialog, Field, Select, useConfirm } from '../../design/ui'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../queries'
import { queryKeys } from '../../queryKeys'
import { errorCode, errorDetails } from './ticketModel'
import { ReadOnlyBadge } from './ReadOnlyBadge'

const NAME_MAX = 80
const SUMMARY_MAX = 200
const TITLE_MAX = 300
const PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const

type Draft = {
  name: string
  summary: string
  title: string
  descriptionMd: string
  typeId: string
  priority: string
  assigneeId: string
  labelIds: string[]
  estimate: string
  isDefault: boolean
}

const blank: Draft = { name: '', summary: '', title: '', descriptionMd: '', typeId: '', priority: '', assigneeId: '', labelIds: [], estimate: '', isDefault: false }

function toDraft(template: TicketTemplate): Draft {
  return {
    name: template.name,
    summary: template.summary,
    title: template.title,
    descriptionMd: template.descriptionMd,
    typeId: template.typeId ?? '',
    priority: template.priority ?? '',
    assigneeId: template.assigneeId ?? '',
    labelIds: template.labelIds,
    estimate: template.estimate ?? '',
    isDefault: template.isDefault,
  }
}

const same = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b)

function toBody(draft: Draft): TicketTemplateBody {
  return {
    name: draft.name.trim(),
    summary: draft.summary,
    title: draft.title,
    descriptionMd: draft.descriptionMd,
    typeId: draft.typeId || null,
    priority: draft.priority || null,
    assigneeId: draft.assigneeId || null,
    labelIds: draft.labelIds,
    estimate: draft.estimate.trim() || null,
    isDefault: draft.isDefault,
  }
}

/** The sentence that says why a template was not saved; `null` when the form itself shows it (the name). */
function saveErrorKey(cause: unknown): MessageKey | 'name' | 'conflict' | 'deleted' {
  const code = errorCode(cause)
  if (code === 'ticket_template_name_taken') return 'name'
  if (code === 'version_conflict') return 'conflict'
  if (code === 'not_found') return 'deleted'
  if (code === 'ticket_template_limit') return 'templates.error.limit'
  if (code === 'label_group_single') return 'templates.error.single'
  if (code === 'forbidden') return 'templates.error.forbidden'
  if (code === 'validation' || code === 'estimate_not_allowed') return 'templates.error.invalid'
  return 'templates.error.save'
}

/** The Project's ticket templates (PFI-150): a settings card for a Project admin. */
export function TicketTemplatesCard(props: Parameters<typeof TicketTemplatesCardBody>[0]) {
  // The screen's texts are a catalog part (`templates`): nothing is drawn until they are in.
  return <CatalogPart name="templates"><TicketTemplatesCardBody {...props} /></CatalogPart>
}

function TicketTemplatesCardBody({ projectId, readOnly = false }: { projectId: string; readOnly?: boolean }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const templates = useQuery(queries.ticketTemplates(projectId))
  const [editing, setEditing] = useState<{ template: TicketTemplate | null; draft: Draft } | null>(null)
  const [error, setError] = useState<MessageKey | null>(null)
  const { confirm, dialog: confirmDialog } = useConfirm()
  const reload = () => queryClient.invalidateQueries({ queryKey: queryKeys.ticketTemplates(projectId) })
  const mark = useMutation({
    mutationFn: ({ template, isDefault }: { template: TicketTemplate; isDefault: boolean }) => api.updateTicketTemplate(template.id, { expectedVersion: template.version, isDefault }),
    onMutate: () => setError(null),
    onError: () => setError('templates.error.save'),
    onSettled: reload,
  })

  async function remove(template: TicketTemplate) {
    const ok = await confirm({
      title: t('templates.delete.title', { name: template.name }),
      body: template.isDefault ? t('templates.delete.bodyDefault') : t('templates.delete.body'),
      confirmLabel: t('templates.delete.confirm'),
      tone: 'danger',
    })
    if (!ok) return
    setError(null)
    try {
      await api.deleteTicketTemplate(template.id, template.version)
    } catch (cause) {
      // Already gone is what was asked for; a newer version means somebody changed it first.
      if (errorCode(cause) !== 'not_found') setError(errorCode(cause) === 'version_conflict' ? 'templates.error.deleteConflict' : 'templates.error.save')
    }
    await reload()
  }

  const items = templates.data ?? []
  return (
    <section className="templates-card" aria-labelledby="templates-card-title">
      <div className="templates-card-head">
        <h3 id="templates-card-title">{t('templates.title')}</h3>
        <ReadOnlyBadge readOnly={readOnly} />
        {readOnly ? null : <Button type="button" variant="secondary" onClick={() => setEditing({ template: null, draft: blank })}>+ {t('templates.new')}</Button>}
      </div>
      <p className="hint">{t('templates.lead')}</p>
      {error ? <p className="board-error" role="alert">{t(error)}</p> : null}
      {templates.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {templates.isError ? <p className="board-error" role="alert">{t('templates.loadError')}</p> : null}
      {templates.isSuccess && items.length === 0 ? <p className="hint">{t('templates.empty')}</p> : null}
      {items.length > 0 ? (
        <ul className="templates-list" aria-label={t('templates.title')}>
          {items.map((template) => (
            <li key={template.id} className="templates-row">
              <div className="templates-row-main">
                <strong>{template.name}</strong>
                {template.isDefault ? <span className="state-chip">{t('templates.default')}</span> : null}
                {template.summary ? <small className="hint">{template.summary}</small> : null}
                {template.unavailable.length > 0 ? <small className="hint">{t('templates.unavailable', { count: String(template.unavailable.length) })}</small> : null}
              </div>
              {readOnly ? null : <Button type="button" variant="secondary" onClick={() => setEditing({ template, draft: toDraft(template) })}>{t('templates.edit')}</Button>}
              {readOnly ? null : <ActionMenu
                label={t('templates.actions', { name: template.name })}
                items={[
                  { key: 'clone', label: t('templates.clone'), onSelect: () => setEditing({ template: null, draft: { ...toDraft(template), name: t('templates.cloneName', { name: template.name }).slice(0, NAME_MAX), isDefault: false } }) },
                  { key: 'default', label: template.isDefault ? t('templates.unsetDefault') : t('templates.setDefault'), onSelect: () => mark.mutate({ template, isDefault: !template.isDefault }) },
                  { key: 'delete', label: t('templates.delete.confirm'), danger: true, onSelect: () => remove(template) },
                ]}
              />}
            </li>
          ))}
        </ul>
      ) : null}
      {editing ? <TemplateDialog projectId={projectId} start={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload() }} onChanged={() => void reload()} /> : null}
      {confirmDialog}
    </section>
  )
}

function TemplateDialog({
  projectId,
  start,
  onClose,
  onSaved,
  onChanged,
}: {
  projectId: string
  start: { template: TicketTemplate | null; draft: Draft }
  onClose: () => void
  onSaved: () => void
  onChanged: () => void
}) {
  const { t } = useI18n()
  const members = useQuery(queries.projectMembers(projectId))
  const types = useQuery(queries.projectTypes(projectId))
  const labels = useQuery(queries.projectLabels(projectId))
  const board = useQuery(queries.projectBoard(projectId))
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [template, setTemplate] = useState(start.template)
  const [saved, setSaved] = useState(start.draft)
  const [draft, setDraft] = useState(start.draft)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<MessageKey | null>(null)
  const [nameTaken, setNameTaken] = useState(false)
  // The choose-one group whose labels were chosen twice: the refusal is said under the labels.
  const [singleGroup, setSingleGroup] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const dirty = !same(draft, saved)
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }))
  const showsEstimate = (board.data?.estimateUnit ?? 'NONE') !== 'NONE'

  async function close() {
    if (dirty && !(await confirm({ title: t('templates.discard.title'), body: t('templates.discard.body'), confirmLabel: t('templates.discard.confirm'), tone: 'danger' }))) return
    onClose()
  }

  async function save() {
    if (busy) return
    setBusy(true)
    setNotice(null)
    setNameTaken(false)
    setSingleGroup(null)
    try {
      if (template) await api.updateTicketTemplate(template.id, { ...toBody(draft), expectedVersion: template.version })
      else await api.createTicketTemplate(projectId, toBody(draft), newIdempotencyKey())
      onSaved()
    } catch (cause) {
      const failure = saveErrorKey(cause)
      if (failure === 'name') setNameTaken(true)
      else if (failure === 'templates.error.single' && typeof errorDetails(cause).groupName === 'string') setSingleGroup(errorDetails(cause).groupName as string)
      else if (failure === 'conflict') setConflict(true)
      else if (failure === 'deleted') {
        setNotice('templates.error.deleted')
        onChanged()
      } else setNotice(failure)
    } finally {
      setBusy(false)
    }
  }

  /** Somebody saved first: what they saved replaces the form, and the version to write against is theirs. */
  async function loadLatest() {
    if (!template) return
    try {
      const latest = await api.getTicketTemplate(template.id)
      setTemplate(latest)
      const next = toDraft(latest)
      setSaved(next)
      setDraft(next)
      setConflict(false)
      onChanged()
    } catch {
      setConflict(false)
      setNotice('templates.error.deleted')
      onChanged()
    }
  }

  /** Keeps what was typed and writes it over the newer version. */
  async function keepMine() {
    if (!template) return
    try {
      const latest = await api.getTicketTemplate(template.id)
      setTemplate(latest)
      setConflict(false)
    } catch {
      setConflict(false)
      setNotice('templates.error.deleted')
      onChanged()
    }
  }

  const deleted = notice === 'templates.error.deleted'
  return (
    <Dialog open title={template ? t('templates.dialog.edit') : t('templates.dialog.new')} onClose={() => void close()} size="lg">
      <form
        className="template-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (focusFirstOver(event.currentTarget)) return
          void save()
        }}
      >
        {conflict ? (
          <div className="board-error" role="alert">
            <p>{t('templates.error.conflict')}</p>
            <Button type="button" variant="secondary" onClick={() => void loadLatest()}>{t('templates.conflict.latest')}</Button>
            <Button type="button" variant="secondary" onClick={() => void keepMine()}>{t('templates.conflict.mine')}</Button>
          </div>
        ) : null}
        <Field label={t('templates.field.name')} need="required" error={nameTaken ? t('templates.error.name') : null} limit={{ value: draft.name, max: NAME_MAX }}>
          <input value={draft.name} required onChange={(event) => set('name', event.target.value)} data-autofocus />
        </Field>
        <Field label={t('templates.field.summary')} hint={t('templates.field.summaryHint')} limit={{ value: draft.summary, max: SUMMARY_MAX }}>
          <input value={draft.summary} onChange={(event) => set('summary', event.target.value.replace(/\s*\n\s*/g, ' '))} />
        </Field>
        <Field label={t('templates.field.title')} limit={{ value: draft.title, max: TITLE_MAX }}>
          <input value={draft.title} onChange={(event) => set('title', event.target.value)} />
        </Field>
        <Field label={t('templates.field.description')} hint={t('templates.field.descriptionHint')}>
          <textarea rows={8} value={draft.descriptionMd} onChange={(event) => set('descriptionMd', event.target.value)} />
        </Field>
        <Field label={t('work.field.type')}>
          <Select value={draft.typeId} onChange={(event) => set('typeId', event.target.value)}>
            <option value="">{t('templates.none')}</option>
            {(types.data ?? []).map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
          </Select>
        </Field>
        <Field label={t('work.field.priority')}>
          <Select value={draft.priority} onChange={(event) => set('priority', event.target.value)}>
            <option value="">{t('templates.none')}</option>
            {PRIORITIES.map((priority) => <option key={priority} value={priority}>{t(`work.priority.${priority}`)}</option>)}
          </Select>
        </Field>
        <Field label={t('work.field.assignee')}>
          <Select value={draft.assigneeId} onChange={(event) => set('assigneeId', event.target.value)}>
            <option value="">{t('templates.none')}</option>
            {(members.data ?? []).map((member) => <option key={member.userId} value={member.userId}>{member.displayName}</option>)}
          </Select>
        </Field>
        <MultiSelect
          label={t('work.field.labels')}
          options={(labels.data ?? []).map((label) => ({ value: label.id, label: label.name }))}
          value={draft.labelIds}
          onChange={(next) => {
            setSingleGroup(null)
            set('labelIds', next)
          }}
          emptyText={t('templates.noLabels')}
        />
        {singleGroup !== null ? <small className="field-error" role="alert">{t('templates.error.singleGroup', { group: singleGroup })}</small> : null}
        {showsEstimate ? (
          <Field label={t('templates.field.estimate')} hint={t('templates.field.estimateHint')}>
            <input inputMode="decimal" value={draft.estimate} onChange={(event) => set('estimate', event.target.value)} />
          </Field>
        ) : null}
        <label className="check-row">
          <input type="checkbox" checked={draft.isDefault} onChange={(event) => set('isDefault', event.target.checked)} /> {t('templates.field.default')}
        </label>
        {notice ? <p className="board-error" role="alert">{t(notice)}</p> : null}
        <div className="dialog-actions">
          <Button type="button" variant="secondary" onClick={() => void close()}>{deleted ? t('close') : t('cancel')}</Button>
          {deleted ? null : <Button type="submit" disabled={busy || conflict || !draft.name.trim() || (template !== null && !dirty)}>{t('templates.save')}</Button>}
        </div>
      </form>
      {confirmDialog}
    </Dialog>
  )
}
