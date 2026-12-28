import { describe, expect, it } from 'vitest'
import contract from '../../../../contracts/openapi.json'
import { automationScreenKo } from './screenMessages'
import { automationScreenEn } from './screenMessages.en'
import { placeOf, saidNote, saidProblem } from './saidByServer'

const schemas = contract.components.schemas as unknown as Record<string, { properties: Record<string, { 'x-known-values'?: string[] }> }>
const ko = automationScreenKo as Record<string, string>
const en = automationScreenEn as Record<string, string>
const i18n = {
  t: (key: string, vars: Record<string, string | number> = {}) => (ko[key] ?? key).replace(/\{(\w+)\}/g, (match, name: string) => String(vars[name] ?? match)),
  has: (key: string) => key in ko,
} as never

describe('sentences of the server in the person\'s language', () => {
  it('has a text in both languages for every code the server can send, with the same values', () => {
    for (const [prefix, schema, property] of [['said', 'AutomationProblem', 'textCode'], ['note', 'AutomationPreview', 'noteCode']] as const) {
      const codes = schemas[schema]!.properties[property]!['x-known-values']!
      expect(codes.length).toBeGreaterThan(0)
      for (const code of codes) {
        const key = `automation.${prefix}.${code}`
        expect(ko[key], key).toBeTruthy()
        expect(en[key], key).toBeTruthy()
        expect(ko[key]!.match(/\{\w+\}/g)?.sort(), key).toEqual(en[key]!.match(/\{\w+\}/g)?.sort())
      }
    }
  })

  it('says a known code in the catalog\'s words, names the place, and keeps the server\'s sentence for an unknown one', () => {
    const problem = { message: 'contains does not apply to priority', textCode: 'operator_field', textValues: { field: 'priority', operator: 'contains' } }
    expect(saidProblem(problem, i18n)).toContain('“우선순위”')
    expect(saidProblem({ message: 'a new rule of a later server', textCode: 'later' }, i18n)).toBe('a new rule of a later server')
    expect(saidNote('as sent', undefined, i18n)).toBe('as sent')
    expect(placeOf('/branches/0/actions/1/params/assigneeId', i18n)).toBe('분기 1 · 작업 2 · 담당자')
    expect(placeOf('', i18n)).toBe('')
  })
})
