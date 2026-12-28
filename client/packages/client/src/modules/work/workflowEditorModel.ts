import type { WorkflowDefinition, WorkflowDraftBody, WorkflowDraftTransition, WorkflowIssue, WorkflowRule } from '@penfii/api-client'
import type { WorkflowState } from '@penfii/contracts'
import { localDay } from '../../format'

/*
 * The pure part of the Workflow editor: what the editor holds, how a transition's rules are grouped for the person (who may
 * run it, what it asks for, what must hold), and how the graph is laid out. The server is the only judge of validity;
 * nothing here decides that a definition is right.
 */

export const RESTRICT_KINDS = ['ROLE', 'USERS', 'ASSIGNEE', 'CREATOR', 'REQUESTER'] as const
export const INPUT_FIELDS = ['assignee', 'priority', 'dueOn', 'labels', 'description', 'type'] as const
export const FIELD_RULE_FIELDS = ['assignee', 'priority', 'dueOn', 'labels', 'description', 'type', 'estimate'] as const
export const PRIORITY_VALUES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const
export const HIERARCHY_KINDS = ['EPIC', 'TASK', 'SUBTASK'] as const

export type RuleGroup = 'restrict' | 'input' | 'validate'
export function groupOf(rule: WorkflowRule): RuleGroup {
  if ((RESTRICT_KINDS as readonly string[]).includes(rule.kind)) return 'restrict'
  return rule.kind === 'INPUT' ? 'input' : 'validate'
}

export function bodyOf(definition: Pick<WorkflowDefinition, 'mode' | 'transitions'>): WorkflowDraftBody {
  return {
    mode: definition.mode,
    transitions: definition.transitions.map((t) => ({ id: t.id, name: t.name, fromStatusId: t.fromStatusId, toStatusId: t.toStatusId, typeIds: t.typeIds, hierarchyKinds: t.hierarchyKinds, rules: t.rules })),
  }
}

/** Two bodies that say the same thing (a missing `id` and a missing filter are not the same as a present one). */
export function sameBody(a: WorkflowDraftBody, b: WorkflowDraftBody): boolean {
  const key = (body: WorkflowDraftBody) => JSON.stringify([body.mode, body.transitions.map((t) => [t.id ?? null, t.name, t.fromStatusId ?? null, t.toStatusId, t.typeIds ?? null, t.hierarchyKinds ?? null, t.rules])])
  return key(a) === key(b)
}

export function uniqueName(base: string, taken: string[]): string {
  const lower = new Set(taken.map((name) => name.trim().toLowerCase()))
  if (!lower.has(base.toLowerCase())) return base
  for (let n = 2; ; n += 1) {
    const candidate = `${base} (${String(n)})`
    if (!lower.has(candidate.toLowerCase())) return candidate
  }
}

export function newTransition(states: WorkflowState[], taken: string[], label: string): WorkflowDraftTransition {
  const ordered = [...states].sort((a, b) => a.position - b.position)
  const from = ordered[0]
  const to = ordered.find((state) => state.id !== from?.id) ?? from
  // Named after its two States (PR-17), as the transitions added for a State with no way out are; `label` only when there
  // is no pair yet.
  const name = from && to && from.id !== to.id ? `${from.name} → ${to.name}` : label
  return { name: uniqueName(name, taken), fromStatusId: from?.id ?? null, toStatusId: to?.id ?? '', typeIds: null, hierarchyKinds: null, rules: [] }
}

/** What a transition's rules say, for the list: the number in each group. */
export function ruleCounts(rules: WorkflowRule[]): Record<RuleGroup, number> {
  const counts = { restrict: 0, input: 0, validate: 0 }
  for (const rule of rules) counts[groupOf(rule)] += 1
  return counts
}

/** Replaces the rules of one group, keeping the others and the order inside each. */
export function withGroup(rules: WorkflowRule[], group: RuleGroup, next: WorkflowRule[]): WorkflowRule[] {
  const order: RuleGroup[] = ['restrict', 'input', 'validate']
  return order.flatMap((g) => (g === group ? next : rules.filter((rule) => groupOf(rule) === g)))
}

export const inGroup = (rules: WorkflowRule[], group: RuleGroup) => rules.filter((rule) => groupOf(rule) === group)

/** The issues the server reported for the transition at `index` (rule issues come with their rule's position in the whole list). */
export function issuesFor(issues: WorkflowIssue[], index: number): WorkflowIssue[] {
  return issues.filter((issue) => issue.transitionIndex === index)
}

export type Placed = { id: string; x: number; y: number }
/** States on a grid, in workflow order, `perRow` to a row. */
export function layoutStates(states: WorkflowState[], perRow: number, cell = { w: 176, h: 96 }): { nodes: Placed[]; width: number; height: number } {
  const ordered = [...states].sort((a, b) => a.position - b.position)
  const nodes = ordered.map((state, i) => ({ id: state.id, x: (i % perRow) * cell.w + 12, y: Math.floor(i / perRow) * cell.h + 12 }))
  const rows = Math.max(1, Math.ceil(ordered.length / perRow))
  return { nodes, width: Math.min(perRow, Math.max(1, ordered.length)) * cell.w + 24, height: rows * cell.h + 24 }
}

/** The operators the server accepts for each field (the same table as its validator). */
export function opsFor(field: string): string[] {
  switch (field) {
    case 'assignee':
    case 'type':
    case 'priority':
      return ['NOT_EMPTY', 'EMPTY', 'EQ', 'NE', 'IN']
    case 'dueOn':
      return ['NOT_EMPTY', 'EMPTY', 'EQ', 'NE', 'GT', 'GTE', 'LT', 'LTE']
    case 'labels':
      return ['NOT_EMPTY', 'EMPTY', 'CONTAINS']
    default:
      return ['NOT_EMPTY', 'EMPTY']
  }
}

export const isValueless = (op: string) => op === 'NOT_EMPTY' || op === 'EMPTY'

/** A rule for `field` and `op` with a value that fits it (the first choice, or today for a date), so it is valid as soon as it is made. */
export function fieldRule(field: string, op: string, first: string | null): WorkflowRule {
  if (isValueless(op)) return { kind: 'FIELD', field, op }
  const one = field === 'dueOn' ? localDay(new Date()) : field === 'priority' ? 'HIGH' : first
  return { kind: 'FIELD', field, op, value: op === 'IN' ? (one ? [one] : []) : one }
}

/** The fields of a Ticket a transition's filters look at. */
export type PathTicket = { statusId: string; hierarchyKind: string; ticketType?: { id: string } | null }
type PathTransition = Pick<WorkflowDraftTransition, 'fromStatusId' | 'toStatusId' | 'typeIds' | 'hierarchyKinds'>

const appliesTo = (transition: PathTransition, ticket: PathTicket) =>
  (transition.typeIds === null || (ticket.ticketType != null && transition.typeIds.includes(ticket.ticketType.id))) &&
  (transition.hierarchyKinds === null || transition.hierarchyKinds.includes(ticket.hierarchyKind))

/**
 * Whether the Workflow lets `ticket` move to the State `to` at all (who may run it and what it asks for are not looked at).
 * The same reading as the server's `resolve_path`: Controlled mode allows only listed transitions; Flexible mode limits
 * a State to its own transitions once it has one. The server still decides; this only keeps a forbidden choice off the screen.
 */
export function pathAllowed(workflow: { mode: string; transitions: PathTransition[] }, ticket: PathTicket, to: string): boolean {
  if (to === ticket.statusId) return false
  const scoped = workflow.transitions.filter((transition) => appliesTo(transition, ticket))
  if (scoped.some((transition) => transition.toStatusId === to && (transition.fromStatusId === null || transition.fromStatusId === ticket.statusId))) return true
  const restricted = workflow.mode === 'CONTROLLED' || scoped.some((transition) => transition.fromStatusId === ticket.statusId)
  return !restricted
}

/** How many other States a listed transition leads to from `from` (filters aside), as the server counts paths out. */
export function pathsOut(transitions: PathTransition[], from: string): number {
  return new Set(transitions.filter((t) => (t.fromStatusId === from || t.fromStatusId === null) && t.toStatusId !== from).map((t) => t.toStatusId)).size
}

/** Whether a State is final: a ticket there is finished, so having no way out may be meant. */
const isFinal = (state: WorkflowState) => state.category === 'DONE' || state.category === 'CANCELED'

/**
 * The States a Controlled Workflow leaves without a way out that matters (M43, X2-10): every State a ticket can get into
 * (the start State, where every new Ticket lands, the States its transitions lead to, filters aside, and on from there)
 * or that already holds Tickets, with no transition out. `stuck` are open States, where a ticket would be trapped;
 * `finals` are Done and Canceled States, which may be ends on purpose. A Flexible Workflow has none (a State without
 * transitions moves freely).
 */
export function deadEnds(body: WorkflowDraftBody, states: WorkflowState[], tickets: (stateId: string) => number): { stuck: WorkflowState[]; finals: WorkflowState[] } {
  if (body.mode !== 'CONTROLLED') return { stuck: [], finals: [] }
  const reached = new Set(states.filter((state) => state.isInitial || tickets(state.id) > 0).map((state) => state.id))
  for (let grew = true; grew;) {
    grew = false
    for (const transition of body.transitions) {
      const from = transition.fromStatusId
      if ((from === null || reached.has(from)) && !reached.has(transition.toStatusId)) {
        reached.add(transition.toStatusId)
        grew = true
      }
    }
  }
  const ends = [...states]
    .sort((a, b) => a.position - b.position)
    .filter((state) => reached.has(state.id) && pathsOut(body.transitions, state.id) === 0)
  return { stuck: ends.filter((state) => !isFinal(state)), finals: ends.filter(isFinal) }
}

/**
 * Transitions that give each dead end a way out: to the next State in order, and to the first Done and Canceled States;
 * a Done or Canceled State gets a way back to the start State. Named "From → To".
 */
export function exitTransitions(ends: WorkflowState[], states: WorkflowState[], taken: string[]): WorkflowDraftTransition[] {
  const ordered = [...states].sort((a, b) => a.position - b.position)
  const start = ordered.find((state) => state.isInitial) ?? ordered[0]
  const done = ordered.find((state) => state.category === 'DONE')
  const canceled = ordered.find((state) => state.category === 'CANCELED')
  const names = [...taken]
  const made: WorkflowDraftTransition[] = []
  for (const end of ends) {
    const finished = isFinal(end)
    const next = ordered[ordered.findIndex((state) => state.id === end.id) + 1]
    const targets = finished ? [start] : [next, done, canceled]
    const seen = new Set<string>()
    for (const target of targets) {
      if (!target || target.id === end.id || seen.has(target.id)) continue
      seen.add(target.id)
      const name = uniqueName(`${end.name} → ${target.name}`, names)
      names.push(name)
      made.push({ name, fromStatusId: end.id, toStatusId: target.id, typeIds: null, hierarchyKinds: null, rules: [] })
    }
  }
  return made
}
