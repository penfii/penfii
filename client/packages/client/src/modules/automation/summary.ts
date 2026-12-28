import type { MessageKey } from '../../i18n/messages'
import { FIELDS, isGroup, isNot, type Branch, type Condition, type Definition, type Trigger } from './model'

type T = (key: MessageKey, vars?: Record<string, string>) => string
/** The name of a status, a label or a person a condition stores by id; undefined while it is not known. */
export type NameOf = (field: string, id: string) => string | undefined
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Korean particles for a word: `subj` 이/가 and `obj` 을/를 by its last syllable, both forms when it is not Hangul. English
 * messages leave them out.
 */
function particles(word: string): { subj: string; obj: string } {
  const code = word.trim().charCodeAt(word.trim().length - 1) - 0xac00
  if (!(code >= 0 && code < 11172)) return { subj: '이(가)', obj: '을(를)' }
  const closed = code % 28 !== 0
  return { subj: closed ? '이' : '가', obj: closed ? '을' : '를' }
}

/** A word from the catalog when there is one (a priority, a state category), else the value itself. */
function word(key: string, fallback: string, t: T): string {
  // A key that is not in the catalog has no text at all.
  const text: string | undefined = t(key as MessageKey)
  return text === undefined || text === key ? fallback : text
}

/** The rule's trigger as the start of a sentence; null while no event is chosen (a blank rule, PR-20). */
export function describeTrigger(trigger: Trigger, t: T): string | null {
  switch (trigger.kind) {
    case 'EVENT': return trigger.eventKind ? t('automation.sentence.whenEvent', { what: t(`automation.event.${trigger.eventKind}` as MessageKey) }) : null
    case 'SCHEDULE': return t('automation.sentence.whenTime', { what: `${t(`automation.every.${trigger.every.kind}` as MessageKey)} ${trigger.time}` })
    case 'DUE_DATE': return t('automation.sentence.whenTime', { what: `${t(`automation.due.${trigger.when.kind}` as MessageKey)} ${trigger.time}` })
    case 'MANUAL': return trigger.buttonLabel ? t('automation.sentence.whenManual', { what: trigger.buttonLabel }) : t('automation.sentence.whenManualPlain')
  }
}

/** The whole rule read back: when, then each branch; a rule with no event chosen says what to do first. */
export function describeRule(definition: Definition, t: T, nameOf?: NameOf): string {
  const { trigger } = definition
  const when = describeTrigger(trigger, t)
  if (when === null) return t('automation.sentence.blank')
  const filter = trigger.kind === 'EVENT' ? trigger.filter : trigger.kind === 'MANUAL' ? null : trigger.targetFilter
  const filtered = filter && !(isGroup(filter) && filter.children.length === 0) ? t('automation.sentence.filter', { condition: describeCondition(filter, t, nameOf) }) : null
  return [when, ...(filtered ? [filtered] : []), ...definition.branches.map((branch, index) => describeBranch(branch, index, definition, t, nameOf, filtered !== null))].join(' ')
}

/** A condition as words (the field and operator names come from the same catalog the editor uses). */
export function describeCondition(condition: Condition, t: T, nameOf?: NameOf): string {
  if (isGroup(condition)) {
    const parts = condition.children.map((c) => describeCondition(c, t, nameOf))
    if (parts.length === 0) return t('automation.sentence.always')
    // One condition needs no "all of"; several read as "a and b" / "a or b" (PR-20).
    if (parts.length === 1 && condition.op !== 'none') return parts[0]!
    if (condition.op === 'all') return parts.join(t('automation.sentence.and'))
    if (condition.op === 'any') return parts.join(t('automation.sentence.or'))
    return `${t(`automation.group.${condition.op}.words` as MessageKey)} (${parts.join(', ')})`
  }
  if (isNot(condition)) return `${t('automation.condition.not')} ${describeCondition(condition.not, t, nameOf)}`
  const known = FIELDS.find((f) => f.id === condition.field)
  // A bare id says nothing to a person: without its name (a removed status, several Projects) the sentence says so.
  // Only an option of the field has a text in the catalog; asking for any other key is an error on the console.
  const valueWord = (v: unknown) => nameOf?.(condition.field, String(v))
    ?? (known?.options?.includes(String(v)) ? word(`automation.value.${String(v)}`, String(v), t) : ID.test(String(v)) ? t('automation.sentence.chosen') : String(v))
  const value = condition.variable ? `{{${condition.variable}}}` : Array.isArray(condition.value) ? condition.value.map(valueWord).join('/') : condition.value === undefined ? '' : valueWord(condition.value)
  const field = known ? t(known.label) : condition.field
  // This ticket is what a rule reads unless it says otherwise; another context is named first.
  const context = condition.context && condition.context !== 'CURRENT' ? `${t(`automation.context.${condition.context}` as MessageKey)} ` : ''
  const is = ['is', 'equals', 'eq'].includes(condition.operator) && value !== ''
  const text = is
    ? t('automation.sentence.leafIs', { field, value, ...particles(field) })
    : t('automation.sentence.leaf', { field, op: t(`automation.op.${condition.operator}` as MessageKey), value, ...particles(field) })
  return `${context}${text}`.trim()
}

/** One branch as a sentence. A branch with no condition says so instead of "if always", unless the trigger already names one. */
export function describeBranch(branch: Branch, index: number, definition: Definition, t: T, nameOf?: NameOf, filtered = false): string {
  const prefix = definition.branches.length > 1 ? `${index + 1}) ` : ''
  // The actions by name, not "1 action(s)" (PR-20).
  const names = branch.actions.map((action) => word(`automation.action.${action.kind}`, action.kind, t)).join(', ')
  const then = names ? t('automation.sentence.then', { actions: names, ...particles(names) }) : t('automation.sentence.noActions')
  if (branch.when) return `${prefix}${t('automation.sentence.if', { condition: describeCondition(branch.when, t, nameOf) })} ${then}`
  if (filtered && !branch.else) return `${prefix}${then}`
  return `${prefix}${t(branch.else ? 'automation.sentence.elseBranch' : 'automation.sentence.noCondition')} ${then}`
}

export const PARAM_LABELS: Record<string, MessageKey> = {
  text: 'automation.param.text', title: 'automation.param.title', description: 'automation.param.description',
  priority: 'automation.field.priority', dueOn: 'automation.field.dueOn', statusId: 'automation.param.statusId',
  assigneeId: 'automation.param.assignee', reason: 'automation.param.reason', comment: 'automation.param.transitionComment',
  otherTicketId: 'automation.param.otherTicket', direction: 'automation.param.direction', sprintId: 'automation.param.sprintId',
  channelId: 'automation.param.channelId', format: 'automation.param.format',
}

/** An action's filled-in parameters as label/value pairs a person can read (no JSON). */
export function describeParams(params: unknown, t: T): { label: string; value: string }[] {
  if (!params || typeof params !== 'object') return []
  return Object.entries(params as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([key, v]) => {
      const labelKey = PARAM_LABELS[key]
      const text = Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? Object.values(v as object).join(', ') : String(v)
      const valueKey = (key === 'format' ? `automation.format.${text}` : `automation.value.${text}`)
      return { label: labelKey ? t(labelKey) : key, value: key === 'priority' || key === 'format' ? word(valueKey, text, t) : text }
    })
}
