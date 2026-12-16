import { describe, expect, it } from 'vitest'
import { automationKo } from './messages'
import { automationScreenKo } from './screenMessages'

const all = { ...automationKo, ...automationScreenKo }

// The lead's automation pass (S4): the Korean strings name a mirror as the rest of the product does ("미러", as on the
// board and in the ticket panel), not with the English word.
describe('Korean automation strings', () => {
  it('say 미러, not Mirror', () => {
    const english = Object.entries(all).filter(([, text]) => /mirror/i.test(text)).map(([key]) => key)
    expect(english).toEqual([])
    expect(all['automation.action.mirror_ticket']).toContain('미러')
  })
})
