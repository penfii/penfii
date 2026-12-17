import { ApiError, isDbUnavailable } from '@penfii/api-client'
import { describe, expect, it } from 'vitest'

import { errorText, lifecycleMessage, lifecycleMessageKey, markWorded, wasWorded } from './errorText'

describe('db_unavailable', () => {
  const unavailable = new ApiError(503, 'db_unavailable', 'the database is temporarily unavailable')

  it('recognises only that code on 503', () => {
    expect(isDbUnavailable(unavailable)).toBe(true)
    expect(isDbUnavailable(new ApiError(503, 'search_unavailable', 'search is down'))).toBe(false)
    expect(isDbUnavailable(new ApiError(500, 'db_unavailable', 'the database is temporarily unavailable'))).toBe(false)
    expect(isDbUnavailable(new Error('no'))).toBe(false)
  })

  it('shows the temporary-unavailable text and not the server sentence', () => {
    expect(errorText(unavailable, 'generic', 'try again')).toBe('try again')
    expect(errorText(new ApiError(503, 'search_unavailable', 'search is down'), 'generic', 'try again')).toBe('search is down')
  })
})

describe('a write refused by an archived or trashed place (PFI-156)', () => {
  const refused = (code: string, reason?: string) => new ApiError(409, code, 'server sentence in English', reason ? { reason } : undefined)

  it.each([
    ['project_archived', undefined, 'life.refused.project'],
    ['project_trashed', undefined, 'life.refused.projectTrashed'],
    ['channel_trashed', undefined, 'life.refused.channelTrashed'],
    ['channel_read_only', 'project', 'life.refused.project'],
    ['channel_read_only', 'channel', 'life.refused.channel'],
    ['channel_read_only', 'team', 'message.readOnlyRefused'],
    ['channel_read_only', undefined, 'life.refused.readOnly'],
    ['state_changed', undefined, 'life.changed.state'],
    ['project_already_archived', undefined, 'life.same.archived'],
    ['project_not_archived', undefined, 'life.same.archived'],
    ['channel_already_trashed', undefined, 'life.same.archived'],
    ['channel_not_trashed', undefined, 'life.same.archived'],
  ])('%s (%s) is worded as %s', (code, reason, key) => {
    expect(lifecycleMessageKey(refused(code, reason))).toBe(key)
  })

  it('leaves every other error alone', () => {
    expect(lifecycleMessageKey(refused('version_conflict'))).toBeNull()
    expect(lifecycleMessageKey(new Error('no'))).toBeNull()
    expect(lifecycleMessage(new ApiError(409, 'team_archived', 'x'))).toBeNull()
  })

  it('marks an error that was worded, so the app-wide notice does not repeat it', () => {
    const error = refused('project_archived')
    expect(wasWorded(error)).toBe(false)
    errorText(error, 'generic')
    expect(wasWorded(error)).toBe(true)
    const own = refused('channel_read_only', 'team')
    markWorded(own)
    expect(wasWorded(own)).toBe(true)
  })
})
