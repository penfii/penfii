import { useCallback, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import type { SpaceLifecycle, SpaceLifecycleCommand, SpaceLifecycleExpected } from '@penfii/contracts'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { lifecycleFailure, type LifecycleFailure } from './lifecycle'
import { runProjectRestore } from '../../data/projectRestore'

export type SpaceKind = 'PROJECT' | 'CHANNEL'
export type CommandResult = { ok: true; state: SpaceLifecycle } | { ok: false; failure: LifecycleFailure }

/**
 * Runs one lifecycle command (archive, unarchive, trash, restore) of a Project or a channel and brings every list that
 * shows it up to date. A retry after an answer that never came keeps the same `Idempotency-Key`, so the server runs the
 * command once; any definite answer (success or refusal) ends that key. The caller says what the screen showed
 * (`expected`), so a state that moved meanwhile is refused (`changed`) instead of overwritten. `onApplied` runs the moment
 * the server has answered and before the lists are read again: a screen that is leaving (the Project just moved to the
 * trash) goes first, so nothing on it reads the Project again and is told "not found".
 */
export function useSpaceCommand(workspaceId: string) {
  const queryClient = useQueryClient()
  const keys = useRef(new Map<string, string>())

  const refresh = useCallback(
    async (kind: SpaceKind, id: string, command?: SpaceLifecycleCommand) => {
      const invalidate = (queryKey: readonly unknown[]) => queryClient.invalidateQueries({ queryKey })
      // What is moved to the trash answers "not found" to its own open screens: they are dropped, not read again.
      if (command === 'trash') {
        const own = kind === 'PROJECT' ? [queryKeys.projectBoard(id), queryKeys.projectPermissions(id), queryKeys.projectPrivateChannels(id)] : []
        for (const queryKey of own) queryClient.removeQueries({ queryKey })
      }
      const trashed = command === 'trash'
      await Promise.all([
        invalidate(queryKeys.space(workspaceId)),
        invalidate(queryKeys.spaceTrash(workspaceId)),
        invalidate(kind === 'PROJECT' ? queryKeys.projectLifecycle(id) : queryKeys.channelLifecycle(id)),
        ...(kind === 'PROJECT' && !trashed
          ? [invalidate(queryKeys.projectBoard(id)), invalidate(queryKeys.projectPermissions(id)), invalidate(queryKeys.projectPrivateChannels(id)), invalidate(queryKeys.all.favorites)]
          : [invalidate(queryKeys.all.favorites)]),
      ])
    },
    [queryClient, workspaceId],
  )

  const run = useCallback(
    async (kind: SpaceKind, id: string, command: SpaceLifecycleCommand, expected?: SpaceLifecycleExpected, onApplied?: () => void): Promise<CommandResult> => {
      const intent = `${kind}:${id}:${command}:${expected ?? ''}`
      const idempotencyKey = keys.current.get(intent) ?? newIdempotencyKey()
      keys.current.set(intent, idempotencyKey)
      try {
        const options = { expectedState: expected, idempotencyKey }
        const request = () => kind === 'PROJECT'
          ? api.projectLifecycle(id, command, options)
          : api.channelLifecycle(id, command, options)
        const state = await (kind === 'PROJECT' && command === 'restore-from-trash'
          ? runProjectRestore(queryClient, id, request)
          : request())
        keys.current.delete(intent)
        onApplied?.()
        await refresh(kind, id, command)
        return { ok: true, state }
      } catch (caught) {
        const failure = lifecycleFailure(caught)
        // An answer that never came may have been applied: the same key is kept for the retry, and the real state is read now.
        if (failure !== 'uncertain') keys.current.delete(intent)
        await refresh(kind, id)
        return { ok: false, failure }
      }
    },
    [queryClient, refresh],
  )

  return { run, refresh }
}
