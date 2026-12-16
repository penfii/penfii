import { describe, expect, it } from 'vitest'
import { docsKo } from './messages'
import { layoutKo } from '../work/layoutMessages'

/** PR-26: one word for one thing, so a person does not wonder whether two names are two features. */
describe('the words for pinned docs and favorites (PR-26)', () => {
  it('calls the pinned docs "핵심 문서" everywhere, and ties the Pins heading to them', () => {
    const texts = Object.values({ ...docsKo, ...layoutKo })
    expect(texts.filter((text) => text.includes('주요 문서'))).toEqual([])
    expect(layoutKo['pins.lead']).toContain('핵심 문서')
  })

  it('says "즐겨찾기에서 제거" with or without the name', () => {
    expect(layoutKo['saved.favorite.remove']).toBe('즐겨찾기에서 제거')
    expect(layoutKo['saved.favorite.removeTitle']).toBe('{title} 즐겨찾기에서 제거')
  })
})
