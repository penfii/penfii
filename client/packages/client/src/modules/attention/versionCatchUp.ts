import type { Query, QueryClient } from '@tanstack/react-query'
import type { Space } from '@penfii/contracts'
import { queryKeys } from '../../data/queryKeys'
import { restartFirstReads } from '../../data/firstReads'

/** A catch-up starts somewhere in this long after the version moved, so a change does not have every screen read at once. */
export const SPREAD_MS = 5000

/**
 * When to read again because the user socket's heartbeat carries another access version than the one last caught up on.
 * One timer and one run at a time: a version that keeps moving does not push the start back, and a slow read is not
 * cancelled by the next catch-up (the newer version is run once after it). At a heartbeat with nothing waiting or running,
 * `retry` is asked for what the last catch-up failed to bring, and `current` is told when that heartbeat carries the version
 * caught up on: what is held then is from before any later change.
 */
export function versionCatchUp(run: (version: string) => Promise<unknown>, retry: () => void, current: () => void = () => undefined, random: () => number = Math.random) {
  let latest: string | null = null
  let applied: string | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let stopped = false

  const schedule = () => {
    if (stopped || running || timer !== undefined || latest === null || latest === applied) return
    timer = setTimeout(() => void start(), random() * SPREAD_MS)
  }
  async function start() {
    timer = undefined
    if (latest === null || latest === applied) return
    applied = latest
    running = true
    try {
      await run(latest)
    } finally {
      running = false
      schedule()
    }
  }
  const drop = () => {
    clearTimeout(timer)
    timer = undefined
  }

  return {
    /** `user.ready`: its own catch-up covers everything up to the version it carried (null: none). */
    ready(version: string | null) {
      drop()
      latest = applied = version
    },
    /** A heartbeat; without a version (the server could not read it in time) it says nothing about access. */
    heartbeat(version: unknown) {
      if (timer === undefined && !running && (typeof version !== 'string' || version === applied)) {
        // No version at all (null, as before a first one) says nothing of how old what is held is.
        if (typeof version === 'string' && version === applied) current()
        retry()
      }
      if (typeof version === 'string') latest = version
      schedule()
    },
    stop() {
      stopped = true
      drop()
    },
  }
}

/** What of a Space decides which cards a person sees and may move: their part in each Project, and the channels. */
const shape = (space: Space) => JSON.stringify([
  (space.projects ?? []).map((project) => `${project.id}:${String(project.participating)}:${String(project.canManage)}:${String(project.canEdit)}`).sort(),
  (space.channels ?? []).map((channel) => channel.id ?? '').sort(),
])

export const spaceChanged = (before: Space, after: Space): boolean => shape(before) !== shape(after)

/**
 * A Board is only marked out of date by a catch-up; it is read again when the Space, read for that catch-up, differs from
 * the one held while the version was still the old one. Every Board of that Workspace then: one can show Mirror cards of
 * another Project. The Space to compare with is the one last compared, or the one `snapshot` saw, current, at a heartbeat
 * with an unchanged version (`forget` drops it when it can no longer be trusted); without one every Board is read, one read
 * too many being better than one missed. `hold` starts waiting for the Space, also over a failed read; `compare` is asked
 * after every read that may have brought it.
 */
export function boardsFollowSpace(client: QueryClient) {
  const known = new Map<string, Space>()
  const waiting = new Map<string, { before: Space | undefined; since: number }>()
  const spaces = () => client.getQueryCache().findAll({ queryKey: queryKeys.all.space, type: 'active' })
  return {
    snapshot() {
      known.clear()
      for (const query of spaces()) {
        const { data, status, isInvalidated } = query.state
        if (data && status === 'success' && !isInvalidated) known.set(String(query.queryKey[1]), data as Space)
      }
    },
    forget: () => known.clear(),
    hold(since: number) {
      for (const query of spaces()) {
        const workspaceId = String(query.queryKey[1])
        const held = waiting.get(workspaceId)
        waiting.set(workspaceId, { before: held ? held.before : known.get(workspaceId), since })
      }
    },
    compare(): Promise<unknown> {
      const reads: Promise<unknown>[] = []
      for (const [workspaceId, { before, since }] of waiting) {
        const state = client.getQueryState<Space>(queryKeys.space(workspaceId))
        if (!state?.data || state.status === 'error' || state.fetchStatus !== 'idle' || state.dataUpdatedAt < since) continue
        waiting.delete(workspaceId)
        known.set(workspaceId, state.data)
        // With the Space as it was, only a Board that failed to read is still owed one.
        const same = !!before && !spaceChanged(before, state.data)
        const of = before && new Set([...(before.projects ?? []), ...(state.data.projects ?? [])].map((project) => String(project.id)))
        const boards = (query: Query) => query.queryKey[0] === 'project-board' && (!of || of.has(String(query.queryKey[1]))) && (!same || query.state.status === 'error')
        // A Board's first read may have left before the change (PFI-251).
        restartFirstReads(client, boards)
        reads.push(client.invalidateQueries({ predicate: boards }))
      }
      return Promise.all(reads)
    },
    clear: () => waiting.clear(),
  }
}
