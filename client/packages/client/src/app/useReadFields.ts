import { useState } from 'react'

type Fields = Record<string, string>

/**
 * The fields of a settings form that says what it read (PFI-239). A field nobody typed in follows the server's value; a
 * field the person changed keeps the value it was filled from (`read`), which the save sends as `expected`, so a change
 * somebody else made since is refused instead of overwritten. `tidy` is the value as the server would store it.
 */
export function useReadFields<T extends Fields>(server: T, tidy: (key: keyof T, value: string) => string) {
  const [state, setState] = useState({ seen: server, read: server, draft: server })
  const [refused, setRefused] = useState(false)
  const keys = Object.keys(server) as (keyof T)[]
  if (keys.some((key) => server[key] !== state.seen[key])) {
    const read = { ...state.read }
    const draft = { ...state.draft }
    for (const key of keys) {
      if (tidy(key, draft[key]!) === read[key]) {
        read[key] = server[key]
        draft[key] = server[key]
      } else if (tidy(key, draft[key]!) === server[key]) read[key] = server[key]
    }
    // A later read that leaves nothing to choose between settles the refusal.
    if (!keys.some((key) => tidy(key, draft[key]!) !== read[key] && server[key] !== read[key])) setRefused(false)
    setState({ seen: server, read, draft })
  }
  const changed = keys.filter((key) => tidy(key, state.draft[key]!) !== state.read[key])
  // Shown only once a save was refused: the values that moved under what the person typed.
  const clashes = refused ? changed.filter((key) => server[key] !== state.read[key]) : []
  return {
    /** A save was refused and there is nothing new to show (the read after it failed, or is still old): the form says the save failed. */
    unexplained: refused && clashes.length === 0 && changed.length > 0,
    draft: state.draft,
    read: state.read,
    changed,
    clashes,
    set: (key: keyof T, value: string) => setState((current) => ({ ...current, draft: { ...current.draft, [key]: value } })),
    refuse: () => setRefused(true),
    /**
     * The save of `sent` went through: that is what the next save will have read. What was typed while it was on its
     * way stays in the box and counts as not saved.
     */
    settle: (sent: Partial<T>) => {
      setRefused(false)
      setState((current) => {
        const read = { ...current.read }
        const draft = { ...current.draft }
        for (const key of keys) {
          const value = sent[key]
          if (value === undefined) continue
          read[key] = value
          if (tidy(key, draft[key]!) === value) draft[key] = value
        }
        return { ...current, read, draft }
      })
    },
    useLatest: () => {
      setRefused(false)
      setState((current) => {
        const read = { ...current.read }
        const draft = { ...current.draft }
        for (const key of clashes) {
          read[key] = server[key]
          draft[key] = server[key]
        }
        return { ...current, read, draft }
      })
    },
    keepMine: () => {
      setRefused(false)
      setState((current) => {
        const read = { ...current.read }
        for (const key of clashes) read[key] = server[key]
        return { ...current, read }
      })
    },
  }
}
