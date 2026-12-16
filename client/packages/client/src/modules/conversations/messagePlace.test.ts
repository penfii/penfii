import { describe, expect, it } from 'vitest'
import { placeLabel } from './messagePlace'

const t = (key: string) => ({ 'place.dm': 'DM', 'place.thread': '스레드' })[key] ?? key

describe('placeLabel', () => {
  it('names a channel, a DM and a thread in either', () => {
    expect(placeLabel({ kind: 'CHANNEL', name: 'general', thread: false }, t)).toBe('#general')
    expect(placeLabel({ kind: 'CHANNEL', name: 'general', thread: true }, t)).toBe('#general · 스레드')
    expect(placeLabel({ kind: 'DM', name: null, thread: false }, t)).toBe('DM')
    expect(placeLabel({ kind: 'DM', name: null, thread: true }, t)).toBe('DM · 스레드')
    expect(placeLabel(undefined, t)).toBeNull()
  })
})
