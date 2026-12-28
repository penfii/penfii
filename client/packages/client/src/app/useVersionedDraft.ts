import { useState } from 'react'
import { isAccessRefusal } from '../ui/accessRefusal'

/**
 * The one rule for a form that edits stored values: what the person typed stays on screen until they save it, throw it away or lose access, and
 * what is sent is the version the editing started from, so someone else's save is never overwritten unseen.
 */

export type Versioned<V> = {
  value: V
  /** Left out where the server checks no version: a save cannot conflict, so what the person did not touch follows the newest values. */
  version?: number
  /** `dataUpdatedAt` of the query, so that an answer equal to the one before still counts as a new one. */
  readAt?: number
}

/** An item both sides changed: the person's value stands, and `take` puts the latest one in its place. */
export type Clash<V> = { key: string; take: (mine: V) => V }

/** The person's changes (`base` to `mine`) laid over `latest`. The same function for a save, "apply my changes" and nothing else. */
export type Merge<V> = (base: V, mine: V, latest: V) => { merged: V; both: Clash<V>[] }

/** An edit kept from before: what was typed, and the value and version it started from. */
export type Restored<V> = { base: V; version: number; mine: V }

export type DraftPhase = 'idle' | 'conflict' | 'applied' | 'applyFailed'

/** One item that is compared and taken as a whole. */
export type DraftUnit<V> = { key: string; pick: (value: V) => unknown; put: (into: V, from: V) => V }

/** Structural equality that ignores the order of keys (the server does not keep it) and reads a missing key as `undefined`. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameValue(item, b[index]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every((key) => sameValue(left[key], right[key]))
}

/** A merge of independent items. Whatever no unit names is not the person's to edit and comes from `latest`. */
export function mergeUnits<V>(units: DraftUnit<V>[]): Merge<V> {
  return (base, mine, latest) => {
    let merged = latest
    const both: Clash<V>[] = []
    for (const unit of units) {
      const was = unit.pick(base)
      const typed = unit.pick(mine)
      if (sameValue(typed, was)) continue
      merged = unit.put(merged, mine)
      const now = unit.pick(latest)
      if (!sameValue(now, was) && !sameValue(now, typed)) both.push({ key: unit.key, take: (draft) => unit.put(draft, latest) })
    }
    return { merged, both }
  }
}

type Snapshot<V> = { value: V; version: number }

type State<V> = {
  id: string
  /** Moves when what was being edited is gone (another target, access refused): answers of earlier requests no longer apply. */
  epoch: number
  base: Snapshot<V> | null
  value: V | null
  /** The newest the server has told, adopted or not. */
  top: Snapshot<V> | null
  seen: Versioned<V> | null
  phase: DraftPhase
  both: Clash<V>[]
  closed: boolean
  lost: Lost<V> | null
}

export type Lost<V> = { base: V; value: V }

function fresh<V>(id: string, epoch: number): State<V> {
  return { id, epoch, base: null, value: null, top: null, seen: null, phase: 'idle', both: [], closed: false, lost: null }
}

/** The state after what the query says now. Returns `state` itself when nothing is new, so it can run on every render. */
function reconcile<V>(state: State<V>, id: string, latest: Versioned<V> | undefined, refused: boolean, merge: Merge<V>, restore?: Restored<V>): State<V> {
  let next = state.id === id ? state : fresh<V>(id, state.epoch + 1)
  if (refused) {
    if (next.closed) return next
    const typed = next.base !== null && next.value !== null && !sameValue(next.value, next.base.value) ? { base: next.base.value, value: next.value } : null
    return { ...fresh<V>(id, next.epoch + 1), closed: true, lost: typed }
  }
  // Closed until a new answer arrives: asking again clears the error, not what was refused.
  if (!latest) return next
  if (next.closed) next = fresh<V>(id, next.epoch)
  const snapshot = { value: latest.value, version: latest.version ?? 0 }
  if (next.base === null || next.value === null) {
    const base = restore ? { value: restore.base, version: restore.version } : snapshot
    return { ...next, base, value: restore ? restore.mine : latest.value, top: snapshot, seen: latest }
  }
  const seen = next.seen
  if (seen && seen.readAt === latest.readAt && seen.version === latest.version && sameValue(seen.value, latest.value)) return next
  // With no version nothing would catch a save that wrote an old value back over someone else's, so only what was typed stays.
  if (latest.version === undefined) {
    return { ...next, base: snapshot, value: merge(next.base.value, next.value, latest.value).merged, top: snapshot, seen: latest }
  }
  // An answer older than what the draft started from (a cache not yet read again after a save) is not news.
  if (snapshot.version < next.base.version) return { ...next, seen: latest }
  const untouched = sameValue(next.value, next.base.value) && next.phase !== 'conflict' && next.phase !== 'applyFailed'
  if (untouched) return { ...next, base: snapshot, value: latest.value, top: snapshot, seen: latest, phase: 'idle', both: [] }
  return { ...next, top: snapshot, seen: latest }
}

export type VersionedDraft<V> = {
  /** Undefined before the first answer and while closed. */
  value: V | undefined
  /** What the editing started from: a save that sends only what was changed compares with this. */
  baseValue: V | undefined
  /** The version to send with a save. */
  baseVersion: number
  dirty: boolean
  /** The stored values moved on since the editing started. */
  changedElsewhere: boolean
  phase: DraftPhase
  /** Items both sides changed, after "apply my changes". */
  both: string[]
  /** The newest values the server told, for showing next to `both`. */
  latestValue: V | undefined
  /** The server refused to read: show nothing of the settings. */
  closed: boolean
  /** While closed, if something was unsaved: the draft and where it started, so that the person's own text can still be copied. */
  lost: Lost<V> | null
  /** "Apply my changes" or "discard" is reading the latest values. */
  applying: boolean
  edit: (update: (value: V) => V) => void
  /** Call with what was sent and what the server answered. Ignored when the form it was sent from is gone. */
  saved: (sent: V, server: Versioned<V>) => void
  /** The save was refused because someone saved first. */
  conflict: () => void
  /** Drops what was typed for the newest values already here. */
  reset: () => void
  takeItem: (key: string) => void
  applyMine: (reread: () => Promise<Versioned<V>>) => Promise<void>
  takeLatest: (reread: () => Promise<Versioned<V>>) => Promise<void>
}

/**
 * The draft of the settings of `id`. `latest` is what the query holds and `error` its error. The component holding this
 * stays on screen while the query loads or fails, or what was typed goes with it.
 */
export function useVersionedDraft<V>({ id, latest, error, merge, restore }: { id: string; latest: Versioned<V> | undefined; error?: unknown; merge: Merge<V>; restore?: Restored<V> }): VersionedDraft<V> {
  const [stored, setState] = useState<State<V>>(() => fresh<V>(id, 0))
  const state = reconcile(stored, id, latest, isAccessRefusal(error), merge, restore)
  // Adjusted while rendering, so no frame shows the older values.
  if (state !== stored) setState(state)
  const [applying, setApplying] = useState(false)
  const { epoch, base, value, top } = state

  /** Changes the form that was on screen when the request left, and nothing once that form is gone. */
  const change = (next: (current: State<V> & { base: Snapshot<V>; value: V }) => State<V>) =>
    setState((current) => (current.epoch !== epoch || current.base === null || current.value === null ? current : next({ ...current, base: current.base, value: current.value })))

  async function read(reread: () => Promise<Versioned<V>>, take: (current: State<V> & { base: Snapshot<V>; value: V }, snapshot: Snapshot<V>) => State<V>) {
    setApplying(true)
    try {
      const answer = await reread()
      const snapshot = { value: answer.value, version: answer.version ?? 0 }
      change((current) => take(current, snapshot.version < current.base.version ? current.base : snapshot))
    } catch {
      change((current) => ({ ...current, phase: 'applyFailed' }))
    } finally {
      setApplying(false)
    }
  }

  return {
    value: value ?? undefined,
    baseValue: base?.value,
    baseVersion: base?.version ?? 0,
    dirty: base !== null && value !== null && !sameValue(value, base.value),
    changedElsewhere: base !== null && top !== null && (top.version > base.version || !sameValue(top.value, base.value)),
    phase: state.phase,
    both: state.both.map((clash) => clash.key),
    latestValue: top?.value,
    closed: state.closed,
    lost: state.lost,
    applying,
    edit: (update) => setState((current) => (current.value === null ? current : { ...current, value: update(current.value) })),
    saved: (sent, server) =>
      change((current) => {
        const snapshot = { value: server.value, version: server.version ?? 0 }
        if (snapshot.version < current.base.version) return current
        // What was typed after sending stays as a change on top of what the server now holds.
        const merged = merge(sent, current.value, server.value).merged
        return { ...current, base: snapshot, value: merged, top: snapshot, phase: 'idle', both: [] }
      }),
    conflict: () => change((current) => ({ ...current, phase: 'conflict', both: [] })),
    reset: () =>
      change((current) => {
        const snapshot = current.top ?? current.base
        return { ...current, base: snapshot, value: snapshot.value, phase: 'idle', both: [] }
      }),
    takeItem: (key) =>
      change((current) => {
        const clash = current.both.find((item) => item.key === key)
        return clash ? { ...current, value: clash.take(current.value), both: current.both.filter((item) => item !== clash) } : current
      }),
    applyMine: (reread) =>
      read(reread, (current, snapshot) => {
        const { merged, both } = merge(current.base.value, current.value, snapshot.value)
        return { ...current, base: snapshot, value: merged, top: snapshot, phase: 'applied', both }
      }),
    takeLatest: (reread) => read(reread, (current, snapshot) => ({ ...current, base: snapshot, value: snapshot.value, top: snapshot, phase: 'idle', both: [] })),
  }
}
