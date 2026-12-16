import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatDate, formatMessageTime } from './format'

describe('formatDate: the day period is in the language the person chose, whatever the engine knows', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  /** An engine whose data lacks Korean day periods: it says "PM" (WebKit here). */
  function webkitLike() {
    const real = Intl.DateTimeFormat
    vi.stubGlobal('Intl', {
      ...Intl,
      DateTimeFormat: class {
        format() { return 'PM 2:25' }
        formatToParts(date: Date) { return new real('ko-KR', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Seoul' }).formatToParts(date).map((part) => ({ ...part, value: part.type === 'dayPeriod' ? (part.value === '오후' ? 'PM' : 'AM') : part.value })) }
      },
      Locale: Intl.Locale,
    })
  }

  it('says 오후 and 오전 in Korean even when the engine says PM and AM', () => {
    webkitLike()
    expect(formatDate('ko-KR', { timeStyle: 'short' }, new Date('2026-12-11T05:25:00Z'))).toBe('오후 2:25')
    expect(formatDate('ko', { timeStyle: 'short' }, new Date('2026-12-11T00:25:00Z'))).toBe('오전 9:25')
  })

  it('leaves English as the engine writes it', () => {
    expect(formatDate('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Seoul' }, new Date('2026-12-11T05:25:00Z'))).toMatch(/^2:25\s?PM$/)
  })

  it('is what the stamp, the message time and the history lines use', () => {
    webkitLike()
    const now = new Date('2026-12-11T06:00:00Z')
    expect(formatMessageTime('2026-12-11T05:25:00Z', 'ko-KR', now)).not.toMatch(/PM|AM/)
  })
})
