import { useQuery } from '@tanstack/react-query'
import { Button, Field, Select } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { PersonPicker } from '../spaces/PersonPicker'
import {
  CHANGE_OPERATORS, CONTEXTS, FIELDS, LIST_OPERATORS, MULTI_CONTEXTS, OPERATORS, VALUELESS, emptyLeaf, fieldSpec, isGroup, isNot, retarget,
  type Condition, type Context, type Leaf,
} from './model'

type Props = {
  workspaceId: string
  /** Projects the rule covers: their statuses and labels are what the pickers offer. */
  projectIds: string[]
  /** Event triggers can compare before and after; others cannot. */
  allowChange: boolean
  variables: readonly string[]
  /** The contexts a condition may be about; all of them when not said. */
  contexts?: readonly Context[]
  condition: Condition
  onChange: (next: Condition) => void
  onRemove?: () => void
  depth?: number
}

const MAX_DEPTH = 3

/** One condition: a group (all / any / none of), a negation, or one comparison. Nesting is limited like the server's. */
export function ConditionEditor(props: Props) {
  const { condition, onChange, onRemove, depth = 0 } = props
  const { t } = useI18n()
  const added = () => (props.contexts ? { ...emptyLeaf(), context: props.contexts[0]!, quantifier: 'ALL' as const } : emptyLeaf())
  if (isGroup(condition)) {
    return (
      <div className="automation-group" role="group" aria-label={t(`automation.group.${condition.op}` as MessageKey)}>
        <div className="automation-group-head">
          <Select aria-label={t('automation.group.label')} value={condition.op} onChange={(event) => onChange({ ...condition, op: event.target.value as 'all' | 'any' | 'none' })}>
            <option value="all">{t('automation.group.all')}</option>
            <option value="any">{t('automation.group.any')}</option>
            <option value="none">{t('automation.group.none')}</option>
          </Select>
          {onRemove ? <Button variant="ghost" onClick={onRemove}>{t('automation.remove')}</Button> : null}
        </div>
        <div className="automation-group-body">
          {condition.children.map((child, index) => (
            <ConditionEditor
              key={index}
              {...props}
              depth={depth + 1}
              condition={child}
              onChange={(next) => onChange({ ...condition, children: condition.children.map((c, i) => (i === index ? next : c)) })}
              onRemove={() => onChange({ ...condition, children: condition.children.filter((_, i) => i !== index) })}
            />
          ))}
          <div className="automation-row-actions">
            <Button variant="secondary" onClick={() => onChange({ ...condition, children: [...condition.children, added()] })}>{t('automation.condition.add')}</Button>
            {depth < MAX_DEPTH ? (
              <Button variant="ghost" onClick={() => onChange({ ...condition, children: [...condition.children, { op: 'any', children: [added()] }] })}>{t('automation.condition.addGroup')}</Button>
            ) : null}
          </div>
        </div>
      </div>
    )
  }
  if (isNot(condition)) {
    return (
      <div className="automation-not">
        <span className="automation-not-label">{t('automation.condition.not')}</span>
        <ConditionEditor {...props} depth={depth + 1} condition={condition.not} onChange={(next) => onChange({ not: next })} onRemove={() => onChange(condition.not)} />
      </div>
    )
  }
  return <LeafEditor {...props} leaf={condition} onChange={onChange} />
}

function LeafEditor({ leaf, onChange, onRemove, workspaceId, projectIds, allowChange, variables, contexts }: Props & { leaf: Leaf }) {
  const { t } = useI18n()
  const spec = fieldSpec(leaf.field)
  const context: Context = leaf.context ?? 'CURRENT'
  const operators = spec ? OPERATORS[spec.type].filter((op) => allowChange || !CHANGE_OPERATORS.has(op)) : []
  const set = (change: Partial<Leaf>) => onChange(retarget(leaf, change))
  const valueless = VALUELESS.has(leaf.operator)
  // The values this field can take, from the Projects the rule covers.
  const boards = useQuery({ ...queries.projectBoard(projectIds[0] ?? ''), enabled: projectIds.length === 1 && spec?.id === 'status' })
  const labels = useQuery({ ...queries.projectLabels(projectIds[0] ?? ''), enabled: projectIds.length === 1 && spec?.id === 'labels' })
  const asList = LIST_OPERATORS.has(leaf.operator)
  const current = Array.isArray(leaf.value) ? (leaf.value as string[]) : leaf.value === undefined ? [] : [String(leaf.value)]
  const choose = (next: string[]) => set({ value: asList ? next : next[0], variable: undefined })
  const options: Array<{ id: string; label: string }> =
    spec?.type === 'enum'
      ? (spec.options ?? []).map((o) => ({ id: o, label: t(`automation.value.${o}` as MessageKey) }))
      : spec?.id === 'status'
        ? (boards.data?.states ?? []).map((s) => ({ id: s.id, label: s.name }))
        : spec?.id === 'labels'
          ? (labels.data ?? []).map((l) => ({ id: l.id, label: l.name }))
          : []
  const variableChoices = variables.filter((v) => v.startsWith('ticket.') || v.startsWith('event.') || v.startsWith('input.') || v === 'actor.id' || v === 'today')
  return (
    <div className="automation-leaf">
      <Field label={t('automation.condition.target')}>
        <Select value={context} onChange={(event) => set({ context: event.target.value as Context, quantifier: MULTI_CONTEXTS.has(event.target.value as Context) ? (leaf.quantifier ?? 'ALL') : undefined })}>
          {CONTEXTS.filter((c) => !contexts || contexts.includes(c) || c === context).map((c) => <option key={c} value={c}>{t(`automation.context.${c}` as MessageKey)}</option>)}
        </Select>
      </Field>
      {MULTI_CONTEXTS.has(context) ? (
        <Field label={t('automation.condition.quantifier')}>
          <Select value={leaf.quantifier ?? 'ALL'} onChange={(event) => set({ quantifier: event.target.value as 'ANY' | 'ALL' | 'NONE' })}>
            <option value="ALL">{t('automation.quantifier.ALL')}</option>
            <option value="ANY">{t('automation.quantifier.ANY')}</option>
            <option value="NONE">{t('automation.quantifier.NONE')}</option>
          </Select>
        </Field>
      ) : null}
      <Field label={t('automation.condition.field')}>
        <Select value={leaf.field} onChange={(event) => set({ field: event.target.value })}>
          {FIELDS.map((f) => <option key={f.id} value={f.id}>{t(f.label)}</option>)}
        </Select>
      </Field>
      <Field label={t('automation.condition.operator')}>
        <Select value={leaf.operator} onChange={(event) => set({ operator: event.target.value })}>
          {operators.map((op) => <option key={op} value={op}>{t(`automation.op.${op}` as MessageKey)}</option>)}
        </Select>
      </Field>
      {valueless || !spec ? null : (
        <div className="automation-value">
          {spec.type === 'user' ? (
            <UserValue workspaceId={workspaceId} value={current[0] ?? ''} onChange={(id) => choose([id])} />
          ) : options.length > 0 ? (
            asList ? (
              <fieldset className="automation-options">
                <legend>{t('automation.condition.value')}</legend>
                {options.map((o) => (
                  <label key={o.id}>
                    <input type="checkbox" checked={current.includes(o.id)} onChange={(event) => choose(event.target.checked ? [...current, o.id] : current.filter((c) => c !== o.id))} /> {o.label}
                  </label>
                ))}
              </fieldset>
            ) : (
              <Field label={t('automation.condition.value')}>
                <Select value={current[0] ?? ''} onChange={(event) => choose([event.target.value])}>
                  <option value="">{t('automation.choose')}</option>
                  {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </Select>
              </Field>
            )
          ) : spec.type === 'number' ? (
            <Field label={t('automation.condition.value')}><input type="number" value={typeof leaf.value === 'number' ? leaf.value : ''} onChange={(event) => set({ value: event.target.value === '' ? undefined : Number(event.target.value) })} /></Field>
          ) : spec.type === 'date' && (leaf.operator === 'withinDays' || leaf.operator === 'lastDays') ? (
            <Field label={t('automation.condition.days')}><input type="number" min={0} value={typeof leaf.value === 'number' ? leaf.value : ''} onChange={(event) => set({ value: event.target.value === '' ? undefined : Number(event.target.value) })} /></Field>
          ) : spec.type === 'date' ? (
            <Field label={t('automation.condition.value')}><input type="date" value={typeof leaf.value === 'string' ? leaf.value : ''} onChange={(event) => set({ value: event.target.value || undefined })} /></Field>
          ) : (
            <Field label={t('automation.condition.value')}><input value={typeof leaf.value === 'string' ? leaf.value : ''} onChange={(event) => set({ value: event.target.value })} /></Field>
          )}
          {spec.type !== 'user' && variableChoices.length > 0 ? (
            <Field label={t('automation.condition.orVariable')}>
              <Select value={leaf.variable ?? ''} onChange={(event) => set(event.target.value ? { variable: event.target.value, value: undefined } : { variable: undefined })}>
                <option value="">{t('automation.choose')}</option>
                {variableChoices.map((v) => <option key={v} value={v}>{v}</option>)}
              </Select>
            </Field>
          ) : null}
        </div>
      )}
      {onRemove ? <Button variant="ghost" onClick={onRemove}>{t('automation.remove')}</Button> : null}
    </div>
  )
}

/** A person for a value: the chosen name is shown from the Workspace's people; the stored value is the id. */
function UserValue({ workspaceId, value, onChange }: { workspaceId: string; value: string; onChange: (id: string) => void }) {
  const { t } = useI18n()
  const people = useQuery({ ...queries.people(workspaceId), enabled: workspaceId.length > 0 })
  const name = people.data?.find((p) => p.userId === value)?.displayName
  return (
    <div className="automation-user-value">
      {value ? <p className="hint">{t('automation.condition.person', { name: name ?? value })}</p> : null}
      <PersonPicker workspaceId={workspaceId} taken={new Set()} label={t('automation.condition.pickPerson')} onPick={(person) => onChange(person.id)} />
    </div>
  )
}
