import { afterEach, describe, expect, it, vi } from 'vitest'
import { localDay } from '../../format'
import { fieldRule } from '../work/workflowEditorModel'

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

describe('a day shown or preset is the person\'s own, not UTC\'s (UI-2 C-11)', () => {
  it('reads an instant as the day on this clock', () => {
    vi.stubEnv('TZ', 'Asia/Seoul')
    expect(localDay(new Date('2026-11-01T18:00:00Z'))).toBe('2026-11-02')
    vi.stubEnv('TZ', 'America/New_York')
    expect(localDay(new Date('2026-11-02T02:00:00Z'))).toBe('2026-11-01')
  })

  it('presets a due-date rule with today as the person counts it', () => {
    vi.stubEnv('TZ', 'Asia/Seoul')
    vi.useFakeTimers({ now: new Date('2026-11-01T18:00:00Z') })
    expect(fieldRule('dueOn', 'EQ', null)).toEqual({ kind: 'FIELD', field: 'dueOn', op: 'EQ', value: '2026-11-02' })
  })
})
