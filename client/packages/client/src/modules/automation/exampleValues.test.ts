import { describe, expect, it } from 'vitest'
import { exampleValues, fillExamples, idVariablesIn, NEUTRAL_PREFIX, type ExampleContext } from './exampleValues'
import { variablesFor } from './model'

const words = { title: 'Made-up title', person: 'Dana Rivera', actor: 'Sam Okafor', list: ['First', 'Second', 'Third'], status: 'In Progress', statusBefore: 'Todo' } as const
const neutral: ExampleContext = { prefix: null, words }

describe('exampleValues (PFI-118)', () => {
  it('has an example for every variable the picker offers', () => {
    const values = exampleValues(neutral)
    for (const name of variablesFor({ kind: 'EVENT', eventKind: 'ticket.status_changed' }, true)) expect(values[name], name).toBeTruthy()
  })

  it('gives each variable the shape a run writes', () => {
    const values = exampleValues({ prefix: 'PAY', words })
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/
    expect(values['ticket.status']).toMatch(uuid)
    expect(values['ticket.assignee']).toMatch(uuid)
    expect(values['actor.id']).toMatch(uuid)
    expect(values['event.after.status']).toBe(values['ticket.status'])
    expect(values['event.before.status']).toMatch(uuid)
    expect(values['ticket.url']).toBe('/t/PAY-123')
    expect(values['ticket.key']).toBe('PAY-123')
    expect(values['ticket.priority']).toBe('HIGH')
    expect(values['search.more']).toBe('0')
    expect(values['search.truncated']).toBe('false')
    expect(values['search.list']).toBe('- PAY-101 First\n- PAY-102 Second\n- PAY-103 Third')
  })

  it('writes a status name for the name variables, as a run does', () => {
    expect(fillExamples('{{event.before.statusName}} > {{event.after.statusName}} ({{ticket.statusName}})', neutral)).toBe('Todo > In Progress (In Progress)')
  })

  it('uses a neutral prefix when no single Project can be named', () => {
    expect(exampleValues(neutral)['ticket.key']).toBe(`${NEUTRAL_PREFIX}-123`)
  })

  it('fills known variables, keeps unknown ones, and writes a default as a run would', () => {
    expect(fillExamples('{{ ticket.key }} {{nope}} {{created.key|default:"none"}} {{ticket.key|default:"x"}} {{input.size}}', neutral))
      .toBe('ABC-123 {{nope}} none ABC-123 example')
  })

  it('lists each id variable once, with the name variable where one exists', () => {
    expect(idVariablesIn('{{actor.id}} {{ticket.key}} {{ticket.status}} {{actor.id}}')).toEqual([
      { variable: 'actor.id', name: 'actor.name' },
      { variable: 'ticket.status', name: 'ticket.statusName' },
    ])
  })
})
