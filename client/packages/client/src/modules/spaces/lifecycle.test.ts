import { ApiError } from '@penfii/api-client'
import type { Project } from '@penfii/contracts'
import { describe, expect, it } from 'vitest'
import { channelReadOnlyBy, isArchived, isArchivedChannel, lifecycleFailure, liveProjects, readOnlyReason, readOnlyRefusal, stateOf } from './lifecycle'

const at = '2026-12-01T09:00:00Z'

describe('what makes a channel read-only (PFI-156)', () => {
  it('names the Project first, then the Team, then the channel itself', () => {
    const channel = { archivedAt: at }
    expect(channelReadOnlyBy(channel, { archivedAt: at }, { archivedAt: at })).toBe('PROJECT')
    expect(channelReadOnlyBy(channel, { archivedAt: null }, { archivedAt: at })).toBe('TEAM')
    expect(channelReadOnlyBy(channel, undefined, undefined)).toBe('CHANNEL')
    expect(channelReadOnlyBy({ archivedAt: null }, { archivedAt: null }, { archivedAt: null })).toBeNull()
    expect(channelReadOnlyBy(undefined, { archivedAt: at }, undefined)).toBeNull()
  })

  it('counts a channel of an archived Project as archived, and only that one', () => {
    const projects = [{ id: 'p1', archivedAt: at }, { id: 'p2', archivedAt: null }] as Project[]
    expect(isArchivedChannel({ id: 'c', projectId: 'p1', archivedAt: null } as never, projects)).toBe(true)
    expect(isArchivedChannel({ id: 'c', projectId: 'p2', archivedAt: null } as never, projects)).toBe(false)
    expect(isArchivedChannel({ id: 'c', projectId: null, archivedAt: at } as never, projects)).toBe(true)
  })
})

describe('Projects that take new work', () => {
  it('leaves out the archived ones', () => {
    const projects = [{ id: 'a', archivedAt: at }, { id: 'b' }, { id: 'c', archivedAt: null }]
    expect(liveProjects(projects).map((project) => project.id)).toEqual(['b', 'c'])
    expect(isArchived(projects[0])).toBe(true)
    expect(stateOf(projects[0]!)).toBe('ARCHIVED')
    expect(stateOf(projects[1]!)).toBe('ACTIVE')
  })
})

describe('what a failed command means', () => {
  it.each([
    [new ApiError(409, 'state_changed', 'x'), 'changed'],
    [new ApiError(409, 'project_already_archived', 'x'), 'same'],
    [new ApiError(409, 'channel_not_trashed', 'x'), 'same'],
    [new ApiError(409, 'project_trashed', 'x'), 'trashed'],
    [new ApiError(409, 'channel_trashed', 'x'), 'trashed'],
    [new ApiError(403, 'forbidden', 'x'), 'forbidden'],
    [new ApiError(404, 'not_found', 'x'), 'gone'],
    [new ApiError(503, 'unavailable', 'x'), 'uncertain'],
    [new ApiError(0, 'network', 'x'), 'uncertain'],
    [new Error('boom'), 'uncertain'],
    [new ApiError(422, 'invalid', 'x'), 'rejected'],
  ])('%#', (caught, expected) => {
    expect(lifecycleFailure(caught)).toBe(expected)
  })

  it('reads a refused write and the reason the server names', () => {
    expect(readOnlyRefusal(new ApiError(409, 'project_archived', 'x'))).toBe('project')
    expect(readOnlyRefusal(new ApiError(409, 'channel_read_only', 'x'))).toBe('channel')
    expect(readOnlyRefusal(new ApiError(500, 'channel_read_only', 'x'))).toBeNull()
    expect(readOnlyReason(new ApiError(409, 'channel_read_only', 'x', { reason: 'project' }))).toBe('PROJECT')
    expect(readOnlyReason(new ApiError(409, 'channel_read_only', 'x', { reason: 'team' }))).toBe('TEAM')
    expect(readOnlyReason(new ApiError(409, 'channel_read_only', 'x'))).toBeNull()
    expect(readOnlyReason(new ApiError(409, 'project_archived', 'x'))).toBeNull()
  })
})
