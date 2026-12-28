import { describe, expect, it } from 'vitest'
import { ko } from '../../i18n/messages.ko'
import { pagesKo } from '../../i18n/pages.ko'

const all = { ...ko, ...pagesKo }

/** PR-26: one word for one thing, so a person does not wonder whether two names are two features. */
describe('the words for pinned docs and favorites (PR-26)', () => {
  it('calls the pinned docs "핵심 문서" everywhere, and ties the Pins heading to them', () => {
    const texts = Object.values(all)
    expect(texts.filter((text) => text.includes('주요 문서'))).toEqual([])
    expect(all['pins.lead']).toContain('핵심 문서')
  })

  it('says "즐겨찾기에서 제거" with or without the name', () => {
    expect(all['saved.favorite.remove']).toBe('즐겨찾기에서 제거')
    expect(all['saved.favorite.removeTitle']).toBe('{title} 즐겨찾기에서 제거')
  })
})
