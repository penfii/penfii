import { describe, expect, it } from 'vitest'
import { lifecycleScreenKo as ko } from './lifecycleScreenMessages'
import { lifecycleScreenEn as en } from './lifecycleScreenMessages.en'

// UI-1-R-9: the trash lists Docs, and its empty text named everything but them.
describe('the empty trash', () => {
  it('names Docs among what is collected there', () => {
    expect(ko['life.trash.emptyBody']).toContain('문서')
    expect(en['life.trash.emptyBody']).toContain('Docs')
  })
})
