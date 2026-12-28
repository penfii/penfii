import type { Dispatch, SetStateAction } from 'react'
import type { HierarchyKind } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import type { Form, FormFacts } from './createFormModel'
import { AssigneeField, DueDateField, LabelField, ParentField, PriorityField, PropRow, RequesterField, TypeField } from './fields'
import type { useProjectContext } from './useProjectContext'

/** The kind of the new Ticket, and for a kind that wants one, its parent. */
export function CreateChoices({ form, facts, busy, onKind, onParent }: { form: Form; facts: FormFacts; busy: boolean; onKind: (kind: HierarchyKind) => void; onParent: (parentId: string | null) => void }) {
  const { t } = useI18n()
  const { parentWanted, parents, subtaskNeedsParent } = facts
  return (
    <>
      <div className="kind-switch" role="radiogroup" aria-label={t('work.create.kind')}>
        {(['EPIC', 'TASK', 'SUBTASK'] as const).map((kind) => (
          <label key={kind} className={form.kind === kind ? 'is-selected' : undefined}>
            <input type="radio" name="ticket-kind" value={kind} checked={form.kind === kind} disabled={busy} onChange={() => onKind(kind)} />
            {t(`work.kind.${kind}`)}
          </label>
        ))}
      </div>
      <small className="field-hint">{t('work.create.kindHint')}</small>
      {/* A subtask cannot be made without its parent, so it is asked here, not under More properties (PR-09). */}
      {parentWanted ? (
        <div className="prop-grid create-parent">
        <PropRow label={t('work.field.parent')}>
          <div>
            <ParentField
              label={t('work.field.parent')}
              value={form.parentId}
              options={parents}
              allowNone={form.kind === 'TASK'}
              disabled={busy}
              onChange={onParent}
            />
            {subtaskNeedsParent ? <small className="field-hint">{t('work.parent.subtaskRequired')}</small> : null}
          </div>
        </PropRow>
        </div>
      ) : null}
    </>
  )
}

/** Every other property that can be set at creation. */
export function CreateProperties({ form, facts, ctx, projectId, channels, busy, userId, open, patch, setForm }: {
  form: Form
  facts: FormFacts
  ctx: NonNullable<ReturnType<typeof useProjectContext>['context']>
  projectId: string
  channels: Array<{ id: string; name: string }>
  busy: boolean
  /** The person creating: the requester until another is chosen. */
  userId: string | undefined
  /** Whether "More properties" starts open. */
  open: boolean
  patch: (next: Partial<Form>) => void
  setForm: Dispatch<SetStateAction<Form>>
}) {
  const { t } = useI18n()
  const { initialState, parent, estimateWanted, estimateInvalid } = facts
  return (
    <>
      <div className="prop-grid">
        <PropRow label={t('work.field.assignee')}>
          <AssigneeField draft value={form.assigneeId} members={ctx.members} disabled={busy} onChange={(assigneeId) => patch({ assigneeId })} />
        </PropRow>
        <PropRow label={t('work.field.requester')}>
          <RequesterField draft value={form.requesterId ?? userId ?? null} members={ctx.members} disabled={busy} onChange={(requesterId) => patch({ requesterId })} />
        </PropRow>
        <PropRow label={t('work.field.priority')}>
          <PriorityField draft value={form.priority} disabled={busy} onChange={(priority) => patch({ priority })} />
        </PropRow>
      </div>

      <details className="more-properties" open={open}>
        <summary>{t('work.create.more')}</summary>
        <div className="prop-grid">
          <PropRow label={t('work.field.type')}>
            <TypeField draft value={form.typeId} types={ctx.types} disabled={busy} onChange={(typeId) => patch({ typeId })} />
          </PropRow>
          <PropRow label={t('work.field.status')}>
            <div>
              <select aria-label={t('work.field.status')} value={initialState?.id ?? ''} disabled>
                {initialState ? <option value={initialState.id}>{initialState.name}</option> : null}
              </select>
              <small className="field-hint">{t('work.create.stateHint')}</small>
            </div>
          </PropRow>
          <PropRow label={t('work.field.labels')}>
            <LabelField projectId={projectId} labels={ctx.labels} selected={form.labelIds} disabled={busy} canCreate={ctx.board.canEdit} onChange={(labelIds) => patch({ labelIds })} />
          </PropRow>
          <PropRow label={t('work.field.dueOn')}>
            <DueDateField value={form.dueOn} disabled={busy} onChange={(dueOn) => patch({ dueOn })} />
          </PropRow>
          {estimateWanted ? (
            <PropRow label={t('work.field.estimate')}>
              <div className="prop-inline estimate-field">
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label={t('work.field.estimate')}
                  aria-invalid={estimateInvalid}
                  placeholder={t('work.estimate.placeholder')}
                  value={form.estimate}
                  disabled={busy}
                  onChange={(event) => patch({ estimate: event.target.value })}
                />
                <span className="estimate-unit" aria-hidden="true">{ctx.board.estimateUnit === 'HOURS' ? 'h' : 'pt'}</span>
                {estimateInvalid ? <small className="field-error" role="alert">{t('work.estimate.invalid')}</small> : null}
              </div>
            </PropRow>
          ) : null}
          {form.kind !== 'EPIC' ? (
            <PropRow label={t('work.field.channel')}>
              <div>
                <select
                  aria-label={t('work.field.channel')}
                  value={form.channelId ?? ''}
                  disabled={busy || (form.kind === 'SUBTASK' && parent !== undefined)}
                  onChange={(event) => setForm((current) => ({ ...current, channelId: event.target.value || null, parentId: current.kind === 'SUBTASK' ? null : current.parentId }))}
                >
                  <option value="">{t('work.channel.project')}</option>
                  {channels.map((channel) => (
                    <option key={channel.id} value={channel.id}>#{channel.name}</option>
                  ))}
                </select>
                {form.kind === 'SUBTASK' && parent ? <small className="field-hint">{t('work.create.channelFromParent')}</small> : null}
              </div>
            </PropRow>
          ) : null}
        </div>
      </details>
    </>
  )
}
