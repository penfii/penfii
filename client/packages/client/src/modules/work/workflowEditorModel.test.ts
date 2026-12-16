import { describe, expect, it } from 'vitest'
import type { WorkflowDraftTransition } from '@penfii/api-client'
import type { WorkflowState } from '@penfii/contracts'
import { deadEnds, exitTransitions, pathAllowed, fieldRule, opsFor, bodyOf, groupOf, inGroup, layoutStates, newTransition, ruleCounts, sameBody, uniqueName, withGroup } from './workflowEditorModel'

const state = (id: string, position: number): WorkflowState => ({ id, projectId: 'p', name: id, category: 'IN_PROGRESS', position, isInitial: false, wipLimit: null })

describe('the Workflow editor model', () => {
  it('groups rules by what they do and replaces one group without touching the others', () => {
    const rules = [{ kind: 'NO_OPEN_BLOCKERS' as const }, { kind: 'ASSIGNEE' as const }, { kind: 'INPUT' as const, fields: ['priority'] }]
    expect(rules.map(groupOf)).toEqual(['validate', 'restrict', 'input'])
    expect(ruleCounts(rules)).toEqual({ restrict: 1, input: 1, validate: 1 })
    const next = withGroup(rules, 'restrict', [{ kind: 'CREATOR' }, { kind: 'REQUESTER' }])
    expect(next.map((r) => r.kind)).toEqual(['CREATOR', 'REQUESTER', 'INPUT', 'NO_OPEN_BLOCKERS'])
    expect(inGroup(next, 'validate')).toEqual([{ kind: 'NO_OPEN_BLOCKERS' }])
  })

  it('names a new transition so it never repeats a name, whatever the case', () => {
    expect(uniqueName('New transition', ['new transition', 'New transition (2)'])).toBe('New transition (3)')
    const t = newTransition([state('b', 2), state('a', 1)], [], 'New transition')
    expect([t.fromStatusId, t.toStatusId, t.id]).toEqual(['a', 'b', undefined])
  })

  it('names a new transition after its two States, From → To, not after the button (PR-17)', () => {
    expect(newTransition([state('b', 2), state('a', 1)], [], 'Add transition').name).toBe('a → b')
    expect(newTransition([state('b', 2), state('a', 1)], ['A → B'], 'Add transition').name).toBe('a → b (2)')
    // With one State there is no pair to name it after.
    expect(newTransition([state('a', 1)], [], 'Add transition').name).toBe('Add transition')
  })

  it('tells a changed body from an unchanged one', () => {
    const base = bodyOf({ mode: 'FLEXIBLE', transitions: [{ id: 'x', name: 'Go', fromStatusId: null, toStatusId: 'b', typeIds: null, hierarchyKinds: null, rules: [] }] })
    expect(sameBody(base, structuredClone(base))).toBe(true)
    expect(sameBody(base, { ...base, mode: 'CONTROLLED' })).toBe(false)
    expect(sameBody(base, { ...base, transitions: [{ ...base.transitions[0]!, rules: [{ kind: 'CREATOR' }] }] })).toBe(false)
  })

  it('lays states out in workflow order, row by row', () => {
    const { nodes, width, height } = layoutStates([state('c', 3), state('a', 1), state('b', 2)], 2)
    expect(nodes.map((n) => n.id)).toEqual(['a', 'b', 'c'])
    expect(nodes[2]!.y).toBeGreaterThan(nodes[0]!.y)
    expect(width).toBeGreaterThan(0)
    expect(height).toBeGreaterThan(0)
  })

  it('offers each field the operators the server accepts and makes a rule that fits at once', () => {
    expect(opsFor('dueOn')).toContain('GTE')
    expect(opsFor('labels')).toEqual(['NOT_EMPTY', 'EMPTY', 'CONTAINS'])
    expect(opsFor('estimate')).toEqual(['NOT_EMPTY', 'EMPTY'])
    expect(fieldRule('priority', 'IN', null)).toEqual({ kind: 'FIELD', field: 'priority', op: 'IN', value: ['HIGH'] })
    expect(fieldRule('assignee', 'EQ', 'u1')).toEqual({ kind: 'FIELD', field: 'assignee', op: 'EQ', value: 'u1' })
    expect(fieldRule('assignee', 'EMPTY', 'u1')).toEqual({ kind: 'FIELD', field: 'assignee', op: 'EMPTY' })
  })
})

describe('ways out of a State (PR-16, M43)', () => {
  const s = (id: string, position: number, category: WorkflowState['category'], isInitial = false): WorkflowState => ({ id, projectId: 'p', name: id, category, position, isInitial, wipLimit: null })
  const states = [s('todo', 1, 'NOT_STARTED', true), s('doing', 2, 'IN_PROGRESS'), s('review', 3, 'IN_PROGRESS'), s('done', 4, 'DONE'), s('canceled', 5, 'CANCELED')]
  const tr = (from: string | null, to: string, extra: Partial<WorkflowDraftTransition> = {}): WorkflowDraftTransition => ({ name: `${from}-${to}`, fromStatusId: from, toStatusId: to, typeIds: null, hierarchyKinds: null, rules: [], ...extra })
  const ticket = { statusId: 'todo', hierarchyKind: 'TASK', ticketType: null }

  const ids = (ends: { stuck: WorkflowState[]; finals: WorkflowState[] }) => ({ stuck: ends.stuck.map((x) => x.id), finals: ends.finals.map((x) => x.id) })

  it('names the start State and every State with tickets that a Controlled Workflow leaves without a way out', () => {
    const body = { mode: 'CONTROLLED' as const, transitions: [tr('doing', 'review')] }
    // Doing and Review cannot be reached (nothing leads to Doing) and hold nothing; Done holds tickets and is final.
    expect(ids(deadEnds(body, states, (id) => (id === 'done' ? 3 : 0)))).toEqual({ stuck: ['todo'], finals: ['done'] })
    expect(ids(deadEnds({ ...body, mode: 'FLEXIBLE' }, states, () => 9))).toEqual({ stuck: [], finals: [] })
    // A transition from any State is a way out of every other State.
    expect(ids(deadEnds({ ...body, transitions: [tr(null, 'canceled')] }, states, () => 1))).toEqual({ stuck: [], finals: ['canceled'] })
  })

  // X2-10: a State a ticket can reach is a trap as soon as one does, tickets or not.
  it('names every State that can be reached from the start, or from a State holding tickets, and has no way out', () => {
    const body = { mode: 'CONTROLLED' as const, transitions: [tr('todo', 'doing'), tr('review', 'done')] }
    expect(ids(deadEnds(body, states, () => 0))).toEqual({ stuck: ['doing'], finals: [] })
    expect(ids(deadEnds(body, states, (id) => (id === 'review' ? 1 : 0)))).toEqual({ stuck: ['doing'], finals: ['done'] })
    // Filters aside: a transition for Epics only still lets an Epic in.
    const epics = { mode: 'CONTROLLED' as const, transitions: [tr('todo', 'review', { hierarchyKinds: ['EPIC'] }), tr('todo', 'canceled')] }
    expect(ids(deadEnds(epics, states, () => 0))).toEqual({ stuck: ['review'], finals: ['canceled'] })
  })

  it('adds a way on, to Done and to Canceled for an open State, and a way back to the start for a finished one', () => {
    const made = exitTransitions([states[0], states[3]], states, ['todo → doing'])
    expect(made.map((x) => [x.fromStatusId, x.toStatusId])).toEqual([['todo', 'doing'], ['todo', 'done'], ['todo', 'canceled'], ['done', 'todo']])
    expect(made[0].name).toBe('todo → doing (2)')
    const body = { mode: 'CONTROLLED' as const, transitions: made }
    expect(ids(deadEnds(body, states, () => 1))).toEqual({ stuck: ['doing', 'review'], finals: ['canceled'] })
  })

  it('reads a path the way the server does: Controlled allows only listed ones, Flexible limits a State once it has its own', () => {
    const controlled = { mode: 'CONTROLLED', transitions: [tr('todo', 'doing'), tr(null, 'canceled'), tr('todo', 'done', { hierarchyKinds: ['EPIC'] })] }
    expect(['doing', 'review', 'done', 'canceled', 'todo'].map((to) => pathAllowed(controlled, ticket, to))).toEqual([true, false, false, true, false])
    expect(pathAllowed(controlled, { ...ticket, hierarchyKind: 'EPIC' }, 'done')).toBe(true)
    const flexible = { mode: 'FLEXIBLE', transitions: [tr('doing', 'review')] }
    expect(pathAllowed(flexible, ticket, 'done')).toBe(true)
    expect(pathAllowed(flexible, { ...ticket, statusId: 'doing' }, 'done')).toBe(false)
    expect(pathAllowed(flexible, { ...ticket, statusId: 'doing' }, 'review')).toBe(true)
    const typed = { mode: 'CONTROLLED', transitions: [tr('todo', 'doing', { typeIds: ['bug'] })] }
    expect(pathAllowed(typed, ticket, 'doing')).toBe(false)
    expect(pathAllowed(typed, { ...ticket, ticketType: { id: 'bug' } }, 'doing')).toBe(true)
  })
})
