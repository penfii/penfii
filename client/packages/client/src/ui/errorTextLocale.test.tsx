import { ApiError } from '@penfii/api-client'
import { afterEach, describe, expect, it } from 'vitest'
import { errorText } from './errorText'

const refused = (code: string, reason?: string) => new ApiError(409, code, 'server sentence in English', reason ? { reason } : undefined)

afterEach(() => localStorage.removeItem('penfii.locale'))

describe('a refused write is worded in the language the person chose (PFI-156)', () => {
  it.each([
    ['ko-KR', 'project_archived', undefined, /프로젝트가 보관되어/],
    ['ko-KR', 'project_trashed', undefined, /휴지통/],
    ['ko-KR', 'channel_read_only', 'channel', /채널이 보관되어/],
    ['ko-KR', 'channel_read_only', undefined, /읽기 전용/],
    ['en-US', 'project_archived', undefined, /Project is archived/],
    ['en-US', 'channel_trashed', undefined, /channel is in the trash/],
    ['en-US', 'channel_read_only', 'project', /Project is archived/],
  ])('%s %s (%s)', (locale, code, reason, expected) => {
    localStorage.setItem('penfii.locale', locale)
    const text = errorText(refused(code, reason), 'generic')
    expect(text).toMatch(expected)
    expect(text).not.toMatch(/server sentence/)
  })
})
