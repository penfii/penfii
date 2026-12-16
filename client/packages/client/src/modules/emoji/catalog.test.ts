import { describe, expect, it } from 'vitest'
import { filterEmoji } from './catalog'

describe('emoji search ranking (CC-26)', () => {
  it('puts a name that starts with the letters first, then a word that does, then the rest', () => {
    expect(filterEmoji('smi')[0]).toEqual({ emoji: '😄', name: 'smile' })
    expect(filterEmoji('smi').slice(1).every((entry) => entry.name.includes(' smile'))).toBe(true)
  })
})
