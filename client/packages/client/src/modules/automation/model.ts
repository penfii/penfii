import type { MessageKey } from '../../i18n/messages'

/** The rule JSON (schema 1) as the Rule Builder edits it. The server validates every rule again; this is only what the editor can build. */
export type Leaf = {
  context?: Context
  quantifier?: 'ANY' | 'ALL' | 'NONE'
  source?: 'AFTER' | 'BEFORE'
  field: string
  operator: string
  value?: unknown
  variable?: string
  otherField?: string
}
export type Condition = { op: 'all' | 'any' | 'none'; children: Condition[] } | { not: Condition } | Leaf
export type Context = 'CURRENT' | 'PARENT' | 'CHILDREN' | 'RELATED' | 'BLOCKING' | 'MIRROR_PLACEMENTS' | 'MATCHING'

export type Recurrence = { kind: 'HOURLY'; n: number } | { kind: 'DAILY' } | { kind: 'WEEKLY'; days: number[] } | { kind: 'MONTHLY'; day: number }
export type DueWhen = { kind: 'BEFORE'; days: number } | { kind: 'TODAY' } | { kind: 'OVERDUE'; days: number }
export type ManualVariable = { name: string; label?: string | null; valueType: 'TEXT' | 'NUMBER' | 'DATE' | 'USER' | 'TICKET_REF' | 'LIST'; required: boolean }
export type Trigger =
  | { kind: 'EVENT'; eventKind: string; transitionId?: string | null; filter?: Condition | null }
  | { kind: 'SCHEDULE'; every: Recurrence; time: string; missed: 'RUN_ONCE' | 'SKIP'; targetFilter?: Condition | null }
  | { kind: 'DUE_DATE'; when: DueWhen; time: string; missed: 'RUN_ONCE' | 'SKIP'; targetFilter?: Condition | null }
  | { kind: 'MANUAL'; buttonLabel?: string | null; targetKind: 'TICKET' | 'PROJECT'; runnableBy: 'EDITOR' | 'ADMIN'; variables: ManualVariable[]; maxTargets: number }

export type Action = { kind: string; params: Record<string, unknown>; target?: 'ticket' | 'parent' }

/** Actions on one ticket: they may work on the parent of the run's ticket instead (server `TICKET_ACTIONS`). */
export const PARENT_TARGET_ACTIONS: ReadonlySet<string> = new Set([
  'change_status', 'assign', 'unassign', 'update_fields', 'comment', 'archive', 'set_parent', 'notify_user', 'assign_sprint', 'unassign_sprint',
  'add_relation', 'remove_relation', 'add_dependency', 'remove_dependency', 'create_subtask',
])
export type Branch = { name: string; when?: Condition | null; else?: boolean; actions: Action[] }
export type FailureNotify = 'OWNER' | 'OWNER_AND_APPROVER' | 'NONE'
export type Definition = {
  schema: 1
  trigger: Trigger
  branchMode: 'IF_ELSE' | 'ALL'
  branches: Branch[]
  scope: { projectIds: string[]; channelIds: string[]; disclosureChannelIds: string[] }
  settings: { allowChain: boolean; maxDepth: number; failureNotify: FailureNotify; timeZone: string | null }
  /** The bounded search behind the Matching tickets context and `{{search.*}}`. */
  search?: { filter: Condition; limit: number }
}

export const SEARCH_VARIABLES = ['search.count', 'search.list', 'search.more', 'search.truncated']

const DAY_OPERATORS: ReadonlySet<unknown> = new Set(['before', 'after', 'on', 'withinDays', 'lastDays', 'overdue'])

/** Whether a rule counts days: a condition on a date, or `{{today}}` in what it writes. Without a zone they are UTC days. */
export function usesDays(part: unknown): boolean {
  if (typeof part === 'string') return /\{\{\s*today\s*\}\}/.test(part)
  if (typeof part !== 'object' || part === null) return false
  if ('operator' in part && DAY_OPERATORS.has(part.operator)) return true
  return Object.values(part).some(usesDays)
}

/** A blank rule: no event chosen and no action (PR-20). Saving a draft like this is allowed; activating it is not. */
export function emptyDefinition(projectIds: string[], timeZone: string | null = null): Definition {
  return {
    schema: 1,
    trigger: { kind: 'EVENT', eventKind: '' },
    branchMode: 'IF_ELSE',
    branches: [{ name: '', actions: [] }],
    scope: { projectIds, channelIds: [], disclosureChannelIds: [] },
    settings: { allowChain: false, maxDepth: 3, failureNotify: 'OWNER', timeZone },
  }
}

/** What a draft still needs before it can be activated: when it runs, then at least one action. The server checks the rest. */
export function missingForActivation(definition: Definition): 'trigger' | 'actions' | null {
  if (definition.trigger.kind === 'EVENT' && !definition.trigger.eventKind) return 'trigger'
  if (definition.branches.every((branch) => branch.actions.length === 0)) return 'actions'
  return null
}

/** A stored draft can be empty or partial (a rule just created); fill what the editor needs. */
/**
 * The trigger with the defaults the server fills in for keys a definition may leave out (`definition.rs`, serde defaults). A rule written
 * through the API or MCP can omit them; the editor reads every one.
 */
function withTriggerDefaults(trigger: Trigger): Trigger {
  switch (trigger.kind) {
    case 'MANUAL':
      return { ...trigger, runnableBy: trigger.runnableBy ?? 'EDITOR', variables: (trigger.variables ?? []).map((v) => ({ ...v, required: v.required ?? true })), maxTargets: trigger.maxTargets ?? 1 }
    case 'SCHEDULE':
      return { ...trigger, every: trigger.every.kind === 'HOURLY' ? { ...trigger.every, n: trigger.every.n ?? 1 } : trigger.every, missed: trigger.missed ?? 'RUN_ONCE' }
    case 'DUE_DATE':
      return { ...trigger, missed: trigger.missed ?? 'RUN_ONCE' }
    case 'EVENT':
      return trigger
  }
}

export function normalize(raw: Record<string, unknown> | null | undefined, projectIds: string[]): Definition {
  const base = emptyDefinition(projectIds)
  if (!raw || typeof raw !== 'object' || !('trigger' in raw)) return base
  const value = raw as Partial<Definition>
  return {
    ...base,
    ...value,
    schema: 1,
    trigger: value.trigger ? withTriggerDefaults(value.trigger) : base.trigger,
    branches: value.branches?.length
      ? value.branches.map((branch) => ({ ...branch, name: branch.name ?? '', actions: (branch.actions ?? []).map((action) => ({ ...action, params: action.params ?? {} })) }))
      : base.branches,
    scope: { ...base.scope, ...(value.scope ?? {}) },
    settings: { ...base.settings, ...(value.settings ?? {}) },
  } as Definition
}

// ---------------------------------------------------------------------------------------------------------------------
// What the editor offers. The server's `definition.rs` is the authority; a value it refuses comes back as a problem.
// ---------------------------------------------------------------------------------------------------------------------

/** A Sprint's events have no ticket: a condition on a ticket's field never holds for them. */
export const isSprintEvent = (trigger: Trigger) => trigger.kind === 'EVENT' && trigger.eventKind.startsWith('sprint.')

/** The triggers offered to a rule. A saved rule may wait for another the server knows; a trashed ticket is not offered
 * because a rule cannot act on it. */
export const EVENT_KINDS = [
  'ticket.created', 'ticket.updated', 'ticket.field_changed', 'ticket.status_changed', 'ticket.assigned', 'ticket.archived', 'ticket.unarchived',
  'ticket.restored', 'ticket.commented', 'ticket.related_added', 'ticket.related_removed', 'ticket.dependency_added',
  'ticket.dependency_removed', 'ticket.milestones_changed', 'ticket.sprint_changed', 'ticket.copied', 'ticket.project_moved',
] as const

export type FieldType = 'text' | 'enum' | 'ref' | 'user' | 'set' | 'date' | 'number'
export type FieldSpec = { id: string; type: FieldType; label: MessageKey; options?: readonly string[] }

export const FIELDS: readonly FieldSpec[] = [
  { id: 'title', type: 'text', label: 'automation.field.title' },
  { id: 'description', type: 'text', label: 'automation.field.description' },
  { id: 'statusCategory', type: 'enum', label: 'automation.field.statusCategory', options: ['NOT_STARTED', 'IN_PROGRESS', 'DONE', 'CANCELED'] },
  { id: 'status', type: 'ref', label: 'automation.field.status' },
  { id: 'priority', type: 'enum', label: 'automation.field.priority', options: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] },
  { id: 'hierarchyKind', type: 'enum', label: 'automation.field.hierarchyKind', options: ['EPIC', 'TASK', 'SUBTASK'] },
  { id: 'assignee', type: 'user', label: 'automation.field.assignee' },
  { id: 'requester', type: 'user', label: 'automation.field.requester' },
  { id: 'labels', type: 'set', label: 'automation.field.labels' },
  { id: 'dueOn', type: 'date', label: 'automation.field.dueOn' },
  { id: 'estimate', type: 'number', label: 'automation.field.estimate' },
  { id: 'openSubtasks', type: 'number', label: 'automation.field.openSubtasks' },
  { id: 'childCount', type: 'number', label: 'automation.field.childCount' },
]

export const OPERATORS: Record<FieldType, readonly string[]> = {
  text: ['equals', 'notEquals', 'contains', 'notContains', 'startsWith', 'isEmpty', 'isNotEmpty', 'changed'],
  enum: ['is', 'isNot', 'in', 'notIn', 'isEmpty', 'isNotEmpty', 'changed', 'changedFrom', 'changedTo'],
  ref: ['is', 'isNot', 'in', 'notIn', 'isEmpty', 'isNotEmpty', 'changed', 'changedFrom', 'changedTo'],
  user: ['is', 'isNot', 'in', 'notIn', 'isEmpty', 'isNotEmpty', 'changed', 'changedFrom', 'changedTo'],
  set: ['hasAny', 'hasAll', 'hasNone', 'isEmpty', 'isNotEmpty', 'changed'],
  date: ['before', 'after', 'on', 'withinDays', 'lastDays', 'overdue', 'isEmpty', 'isNotEmpty', 'changed'],
  number: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'isEmpty', 'isNotEmpty', 'changed'],
}

export const VALUELESS = new Set(['isEmpty', 'isNotEmpty', 'overdue', 'changed'])
export const LIST_OPERATORS = new Set(['in', 'notIn', 'hasAny', 'hasAll', 'hasNone'])
export const CHANGE_OPERATORS = new Set(['changed', 'changedFrom', 'changedTo'])
export const CONTEXTS: readonly Context[] = ['CURRENT', 'PARENT', 'CHILDREN', 'RELATED', 'BLOCKING', 'MIRROR_PLACEMENTS', 'MATCHING']
export const MULTI_CONTEXTS = new Set<Context>(['CHILDREN', 'RELATED', 'BLOCKING', 'MIRROR_PLACEMENTS', 'MATCHING'])

export const fieldSpec = (id: string): FieldSpec | undefined => FIELDS.find((field) => field.id === id)

export function emptyLeaf(): Leaf {
  return { context: 'CURRENT', field: 'priority', operator: 'is', value: 'HIGH' }
}

/** A leaf with its operator and value made valid after the field or operator changed. */
export function retarget(leaf: Leaf, change: Partial<Leaf>): Leaf {
  const next: Leaf = { ...leaf, ...change }
  const spec = fieldSpec(next.field)
  if (!spec) return next
  if (change.field && change.field !== leaf.field) {
    next.operator = OPERATORS[spec.type][0] ?? 'is'
    delete next.value
    delete next.variable
    delete next.otherField
    if (spec.type === 'enum') next.value = spec.options?.[0]
  }
  if (!OPERATORS[spec.type].includes(next.operator)) next.operator = OPERATORS[spec.type][0] ?? 'is'
  if (VALUELESS.has(next.operator)) {
    delete next.value
    delete next.variable
    delete next.otherField
  }
  if (LIST_OPERATORS.has(next.operator) && next.value !== undefined && !Array.isArray(next.value)) next.value = [next.value]
  if (!LIST_OPERATORS.has(next.operator) && Array.isArray(next.value)) next.value = next.value[0]
  return next
}

export const isGroup = (c: Condition): c is Extract<Condition, { op: string }> => 'op' in c
export const isNot = (c: Condition): c is Extract<Condition, { not: Condition }> => 'not' in c

// ---------------------------------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------------------------------

export type ActionCategory = 'work' | 'plan' | 'messenger' | 'cross'
export const ACTION_CATEGORIES: readonly ActionCategory[] = ['work', 'plan', 'messenger', 'cross']
export type ActionSpec = { kind: string; label: MessageKey; needsTicket: boolean; category: ActionCategory }

/** The actions the engine runs today; the rest of the server's list is added here when its action lands. */
export const ACTIONS: readonly ActionSpec[] = [
  { kind: 'comment', label: 'automation.action.comment', needsTicket: true , category: 'work' },
  { kind: 'change_status', label: 'automation.action.change_status', needsTicket: true , category: 'work' },
  { kind: 'assign', label: 'automation.action.assign', needsTicket: true , category: 'work' },
  { kind: 'unassign', label: 'automation.action.unassign', needsTicket: true , category: 'work' },
  { kind: 'update_fields', label: 'automation.action.update_fields', needsTicket: true , category: 'work' },
  { kind: 'create_ticket', label: 'automation.action.create_ticket', needsTicket: false , category: 'work' },
  { kind: 'create_subtask', label: 'automation.action.create_subtask', needsTicket: true , category: 'work' },
  { kind: 'archive', label: 'automation.action.archive', needsTicket: true , category: 'work' },
  { kind: 'add_relation', label: 'automation.action.add_relation', needsTicket: true , category: 'work' },
  { kind: 'remove_relation', label: 'automation.action.remove_relation', needsTicket: true , category: 'work' },
  { kind: 'add_dependency', label: 'automation.action.add_dependency', needsTicket: true , category: 'work' },
  { kind: 'remove_dependency', label: 'automation.action.remove_dependency', needsTicket: true , category: 'work' },
  { kind: 'assign_sprint', label: 'automation.action.assign_sprint', needsTicket: true , category: 'plan' },
  { kind: 'unassign_sprint', label: 'automation.action.unassign_sprint', needsTicket: true , category: 'plan' },
  { kind: 'copy_ticket', label: 'automation.action.copy_ticket', needsTicket: true , category: 'cross' },
  { kind: 'send_channel_message', label: 'automation.action.send_channel_message', needsTicket: false , category: 'messenger' },
  { kind: 'set_parent', label: 'automation.action.set_parent', needsTicket: true , category: 'work' },
  { kind: 'notify_user', label: 'automation.action.notify_user', needsTicket: true , category: 'messenger' },
  { kind: 'mirror_ticket', label: 'automation.action.mirror_ticket', needsTicket: true , category: 'cross' },
  { kind: 'change_mirror_placement', label: 'automation.action.change_mirror_placement', needsTicket: true , category: 'cross' },
  { kind: 'remove_mirror', label: 'automation.action.remove_mirror', needsTicket: true , category: 'cross' },
  { kind: 'move_ticket', label: 'automation.action.move_ticket', needsTicket: true , category: 'cross' },
]

export function newAction(kind: string): Action {
  switch (kind) {
    case 'comment': return { kind, params: { text: '', format: 'markdown' } }
    case 'change_status': return { kind, params: { statusId: '' } }
    case 'assign': return { kind, params: { assigneeId: '{{actor.id}}' } }
    case 'update_fields': return { kind, params: { priority: 'HIGH' } }
    case 'create_ticket': case 'create_subtask': return { kind, params: { title: '', format: 'markdown' } }
    case 'add_dependency': return { kind, params: { otherTicketId: '', direction: 'blocks' } }
    case 'notify_user': return { kind, params: { recipientId: '{{ticket.assignee}}', text: '', format: 'plain' } }
    case 'mirror_ticket': case 'change_mirror_placement': case 'remove_mirror': case 'move_ticket': return { kind, params: { projectId: '' } }
    case 'send_channel_message': return { kind, params: { channelId: '', text: '', format: 'markdown' } }
    default: return { kind, params: {} }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------------------------------------------------

const TICKET_VARIABLES = ['ticket.key', 'ticket.title', 'ticket.url', 'ticket.statusName', 'ticket.status', 'ticket.priority', 'ticket.assignee', 'ticket.assigneeName', 'ticket.dueOn']
const EVENT_FIELDS = ['statusName', 'status', 'priority', 'assignee', 'dueOn', 'title']
const EVENT_VARIABLES = EVENT_FIELDS.flatMap((field) => [`event.before.${field}`, `event.after.${field}`])

/** The variables valid for this trigger, for the picker. */
export function variablesFor(trigger: Trigger, hasSearch = false): string[] {
  const list = ['actor.id', 'actor.name', 'today']
  if (hasSearch) list.push(...SEARCH_VARIABLES)
  if (trigger.kind !== 'SCHEDULE' || trigger.targetFilter) list.unshift(...TICKET_VARIABLES)
  if (trigger.kind === 'EVENT') list.push(...EVENT_VARIABLES)
  if (trigger.kind === 'MANUAL') for (const v of trigger.variables) if (v.name) list.push(`input.${v.name}`)
  return list
}

export function variableLabel(name: string): MessageKey | null {
  const key = `automation.var.${name}` as MessageKey
  return KNOWN_VARIABLE_KEYS.has(name) ? key : null
}

const KNOWN_VARIABLE_KEYS = new Set([...TICKET_VARIABLES, ...EVENT_VARIABLES, ...SEARCH_VARIABLES, 'actor.id', 'actor.name', 'today'])

/** A problem's JSON pointer to the editor step it belongs to. */
export function stepOf(pointer: string): 'when' | 'if' | 'then' | 'settings' | 'preview' | 'history' {
  if (pointer.startsWith('/trigger')) return 'when'
  if (pointer.includes('/when')) return 'if'
  if (pointer.startsWith('/branches')) return 'then'
  return 'settings'
}
