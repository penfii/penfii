import { Field, Select } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { Button } from '../../design/ui'
import { ConditionEditor } from './ConditionEditor'
import { EVENT_KINDS, emptyLeaf, isSprintEvent, variablesFor, type Condition, type Recurrence, type Trigger } from './model'

type Props = { workspaceId: string; projectIds: string[]; trigger: Trigger; timeZone: string | null; onChange: (next: Trigger) => void }

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7]

/** The WHEN step. Each kind shows only its own settings: an event its change filter, a schedule or due date the time zone and missed-run policy, a manual rule its button. */
export function TriggerEditor({ workspaceId, projectIds, trigger, timeZone, onChange }: Props) {
  const { t } = useI18n()
  const switchKind = (kind: Trigger['kind']) => {
    switch (kind) {
      case 'EVENT': return onChange({ kind, eventKind: 'ticket.status_changed' })
      case 'SCHEDULE': return onChange({ kind, every: { kind: 'DAILY' }, time: '09:00', missed: 'RUN_ONCE', targetFilter: { op: 'all', children: [emptyLeaf()] } })
      case 'DUE_DATE': return onChange({ kind, when: { kind: 'TODAY' }, time: '09:00', missed: 'RUN_ONCE' })
      case 'MANUAL': return onChange({ kind, targetKind: 'TICKET', runnableBy: 'EDITOR', variables: [], maxTargets: 1 })
    }
  }
  const filterEditor = (value: Condition | null | undefined, set: (next: Condition | null) => void, allowChange: boolean) => (
    <div className="automation-filter">
      <h4>{t(allowChange ? 'automation.when.eventFilter' : 'automation.when.targetFilter')}</h4>
      {value ? (
        <>
          <ConditionEditor workspaceId={workspaceId} projectIds={projectIds} allowChange={allowChange} variables={variablesFor(trigger)} condition={value} onChange={(next) => set(next)} />
          <Button variant="ghost" onClick={() => set(null)}>{t('automation.filter.clear')}</Button>
        </>
      ) : isSprintEvent(trigger) ? null : (
        <Button variant="secondary" onClick={() => set({ op: 'all', children: [emptyLeaf()] })}>{t('automation.filter.add')}</Button>
      )}
      {isSprintEvent(trigger) ? <p className="hint">{t('automation.filter.sprint')}</p> : null}
    </div>
  )
  return (
    <div className="automation-step-body">
      <Field label={t('automation.when.kind')}>
        <Select value={trigger.kind} onChange={(event) => switchKind(event.target.value as Trigger['kind'])}>
          {(['EVENT', 'SCHEDULE', 'DUE_DATE', 'MANUAL'] as const).map((k) => <option key={k} value={k}>{t(`automation.trigger.${k}` as MessageKey)}</option>)}
        </Select>
      </Field>
      {trigger.kind === 'EVENT' ? (
        <>
          <Field label={t('automation.when.event')}>
            <Select value={trigger.eventKind} onChange={(event) => onChange({ ...trigger, eventKind: event.target.value })}>
              {trigger.eventKind ? null : <option value="" disabled>{t('automation.event.choose')}</option>}
              {[...EVENT_KINDS, ...(trigger.eventKind && !(EVENT_KINDS as readonly string[]).includes(trigger.eventKind) ? [trigger.eventKind] : [])].map((k) => <option key={k} value={k}>{t(`automation.event.${k}` as MessageKey)}</option>)}
            </Select>
          </Field>
          {trigger.eventKind === 'ticket.trashed' ? <p className="hint">{t('automation.event.trashedNote')}</p> : null}
          {filterEditor(trigger.filter, (next) => onChange({ ...trigger, filter: next }), true)}
        </>
      ) : null}
      {trigger.kind === 'SCHEDULE' ? (
        <>
          <RecurrenceEditor value={trigger.every} onChange={(every) => onChange({ ...trigger, every })} />
          <Schedule time={trigger.time} missed={trigger.missed} timeZone={timeZone} onTime={(time) => onChange({ ...trigger, time })} onMissed={(missed) => onChange({ ...trigger, missed })} />
          {filterEditor(trigger.targetFilter, (next) => onChange({ ...trigger, targetFilter: next }), false)}
        </>
      ) : null}
      {trigger.kind === 'DUE_DATE' ? (
        <>
          <Field label={t('automation.when.due')}>
            <Select value={trigger.when.kind} onChange={(event) => onChange({ ...trigger, when: event.target.value === 'TODAY' ? { kind: 'TODAY' } : { kind: event.target.value as 'BEFORE' | 'OVERDUE', days: 1 } })}>
              <option value="BEFORE">{t('automation.due.BEFORE')}</option>
              <option value="TODAY">{t('automation.due.TODAY')}</option>
              <option value="OVERDUE">{t('automation.due.OVERDUE')}</option>
            </Select>
          </Field>
          {trigger.when.kind !== 'TODAY' ? (
            <Field label={t('automation.condition.days')}>
              <input type="number" min={1} max={30} value={trigger.when.days} onChange={(event) => onChange({ ...trigger, when: { kind: trigger.when.kind as 'BEFORE' | 'OVERDUE', days: Number(event.target.value) } })} />
            </Field>
          ) : null}
          <Schedule time={trigger.time} missed={trigger.missed} timeZone={timeZone} onTime={(time) => onChange({ ...trigger, time })} onMissed={(missed) => onChange({ ...trigger, missed })} />
          {filterEditor(trigger.targetFilter, (next) => onChange({ ...trigger, targetFilter: next }), false)}
        </>
      ) : null}
      {trigger.kind === 'MANUAL' ? (
        <>
          <Field label={t('automation.manual.button')}>
            <input value={trigger.buttonLabel ?? ''} onChange={(event) => onChange({ ...trigger, buttonLabel: event.target.value || null })} />
          </Field>
          <Field label={t('automation.manual.target')}>
            <Select value={trigger.targetKind} onChange={(event) => onChange({ ...trigger, targetKind: event.target.value as 'TICKET' | 'PROJECT' })}>
              <option value="TICKET">{t('automation.manual.target.TICKET')}</option>
              <option value="PROJECT">{t('automation.manual.target.PROJECT')}</option>
            </Select>
          </Field>
          <Field label={t('automation.manual.runnableBy')}>
            <Select value={trigger.runnableBy} onChange={(event) => onChange({ ...trigger, runnableBy: event.target.value as 'EDITOR' | 'ADMIN' })}>
              <option value="EDITOR">{t('automation.manual.runnableBy.EDITOR')}</option>
              <option value="ADMIN">{t('automation.manual.runnableBy.ADMIN')}</option>
            </Select>
          </Field>
          {trigger.targetKind === 'TICKET' ? (
            <Field label={t('automation.manual.maxTargets')} hint={t('automation.manual.maxTargetsHint')}>
              <input type="number" min={1} max={25} value={trigger.maxTargets} onChange={(event) => onChange({ ...trigger, maxTargets: Number(event.target.value) })} />
            </Field>
          ) : null}
          <ManualInputs trigger={trigger} onChange={onChange} />
        </>
      ) : null}
    </div>
  )
}

function Schedule({ time, missed, timeZone, onTime, onMissed }: { time: string; missed: 'RUN_ONCE' | 'SKIP'; timeZone: string | null; onTime: (v: string) => void; onMissed: (v: 'RUN_ONCE' | 'SKIP') => void }) {
  const { t } = useI18n()
  return (
    <>
      <Field label={t('automation.when.time')} hint={timeZone ? t('automation.when.timeZoneHint', { zone: timeZone }) : t('automation.when.timeZoneMissing')}>
        <input type="time" value={time} onChange={(event) => onTime(event.target.value)} />
      </Field>
      <Field label={t('automation.when.missed')} hint={t('automation.when.missedHint')}>
        <Select value={missed} onChange={(event) => onMissed(event.target.value as 'RUN_ONCE' | 'SKIP')}>
          <option value="RUN_ONCE">{t('automation.missed.RUN_ONCE')}</option>
          <option value="SKIP">{t('automation.missed.SKIP')}</option>
        </Select>
      </Field>
    </>
  )
}

function RecurrenceEditor({ value, onChange }: { value: Recurrence; onChange: (next: Recurrence) => void }) {
  const { t } = useI18n()
  return (
    <>
      <Field label={t('automation.when.every')}>
        <Select
          value={value.kind}
          onChange={(event) => {
            const kind = event.target.value as Recurrence['kind']
            onChange(kind === 'HOURLY' ? { kind, n: 1 } : kind === 'WEEKLY' ? { kind, days: [1] } : kind === 'MONTHLY' ? { kind, day: 1 } : { kind })
          }}
        >
          {(['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY'] as const).map((k) => <option key={k} value={k}>{t(`automation.every.${k}` as MessageKey)}</option>)}
        </Select>
      </Field>
      {value.kind === 'HOURLY' ? (
        <Field label={t('automation.every.hours')}><input type="number" min={1} max={24} value={value.n} onChange={(event) => onChange({ kind: 'HOURLY', n: Number(event.target.value) })} /></Field>
      ) : null}
      {value.kind === 'WEEKLY' ? (
        <fieldset className="automation-options">
          <legend>{t('automation.every.days')}</legend>
          {WEEKDAYS.map((d) => (
            <label key={d}>
              <input type="checkbox" checked={value.days.includes(d)} onChange={(event) => onChange({ kind: 'WEEKLY', days: event.target.checked ? [...value.days, d].sort() : value.days.filter((x) => x !== d) })} /> {t(`automation.weekday.${d}` as MessageKey)}
            </label>
          ))}
        </fieldset>
      ) : null}
      {value.kind === 'MONTHLY' ? (
        <Field label={t('automation.every.dayOfMonth')} hint={t('automation.every.dayOfMonthHint')}>
          <input type="number" min={1} max={28} value={value.day} onChange={(event) => onChange({ kind: 'MONTHLY', day: Number(event.target.value) })} />
        </Field>
      ) : null}
    </>
  )
}

function ManualInputs({ trigger, onChange }: { trigger: Extract<Trigger, { kind: 'MANUAL' }>; onChange: (next: Trigger) => void }) {
  const { t } = useI18n()
  const set = (index: number, patch: Partial<Extract<Trigger, { kind: 'MANUAL' }>['variables'][number]>) =>
    onChange({ ...trigger, variables: trigger.variables.map((v, i) => (i === index ? { ...v, ...patch } : v)) })
  return (
    <div className="automation-manual-inputs">
      <h4>{t('automation.manual.inputs')}</h4>
      <p className="hint">{t('automation.manual.inputsHint')}</p>
      {trigger.variables.map((v, index) => (
        <div key={index} className="automation-manual-input">
          <Field label={t('automation.manual.inputName')}><input value={v.name} onChange={(event) => set(index, { name: event.target.value.replace(/[^A-Za-z0-9_]/g, '') })} /></Field>
          <Field label={t('automation.manual.inputLabel')}><input value={v.label ?? ''} onChange={(event) => set(index, { label: event.target.value || null })} /></Field>
          <Field label={t('automation.manual.inputType')}>
            <Select value={v.valueType} onChange={(event) => set(index, { valueType: event.target.value as typeof v.valueType })}>
              {(['TEXT', 'NUMBER', 'DATE', 'USER'] as const).map((k) => <option key={k} value={k}>{t(`automation.valueType.${k}` as MessageKey)}</option>)}
            </Select>
          </Field>
          <label><input type="checkbox" checked={v.required} onChange={(event) => set(index, { required: event.target.checked })} /> {t('automation.manual.inputRequired')}</label>
          <Button variant="ghost" onClick={() => onChange({ ...trigger, variables: trigger.variables.filter((_, i) => i !== index) })}>{t('automation.remove')}</Button>
        </div>
      ))}
      <Button variant="secondary" onClick={() => onChange({ ...trigger, variables: [...trigger.variables, { name: '', label: null, valueType: 'TEXT', required: true }] })}>{t('automation.manual.addInput')}</Button>
    </div>
  )
}
