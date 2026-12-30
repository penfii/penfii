import { useCallback, useState } from 'react'

/**
 * The text being read stays as it was when it was first seen, though its query goes on being refreshed (PFI-347): a save
 * by someone else does not move what is on screen until the person asks. A source that is gone (access lost) takes the
 * held copy with it.
 */
export function useHeld<T>(key: string | null, value: T | undefined, lost: boolean, same: (a: T, b: T) => boolean) {
  const [state, setState] = useState<{ key: string | null; value: T | undefined }>({ key: null, value: undefined })
  const stale = state.key !== key || lost
  const next = lost ? undefined : stale || state.value === undefined ? value : state.value
  if (state.key !== key || state.value !== next) setState({ key, value: next })
  const refresh = useCallback(() => setState({ key, value }), [key, value])
  return { held: next, newer: next !== undefined && value !== undefined && !same(next, value), refresh }
}
