import type { ReferenceKind, ResolvedReference } from '@penfii/contracts'

const RETRIES = 3

type Key = `${ReferenceKind}:${string}`
const keyOf = (kind: ReferenceKind, id: string): Key => `${kind}:${id}`

/**
 * What a reference or mention node shows is never stored in the page: the editor asks the server
 * (`references/resolve`) and gets a title only for what the viewer may read. Requests made in the same
 * moment go out as one call (at most 100 items), and an answer is kept for the life of the page view.
 */
export class ReferenceResolver {
  private cache = new Map<Key, ResolvedReference>()
  private waiting = new Map<Key, { kind: ReferenceKind; id: string }>()
  private inflight = new Set<Key>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private listeners = new Set<() => void>()
  private version = 0
  /** Bumped by `refresh`: an answer to a request made before it is dropped, so a title the reader may no longer see does not come back. */
  private generation = 0
  /** Items whose request failed (shown as unavailable meanwhile) and how often they were retried. */
  private failed = new Map<Key, { kind: ReferenceKind; id: string }>()
  private attempts = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly fetchAll: (items: Array<{ kind: ReferenceKind; id: string }>) => Promise<ResolvedReference[]>,
    private readonly delayMs = 25,
    private readonly retryDelayMs = 2000,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Changes whenever an answer arrives, for `useSyncExternalStore`. */
  getVersion = (): number => this.version

  peek(kind: ReferenceKind, id: string): ResolvedReference | undefined {
    return this.cache.get(keyOf(kind, id))
  }

  /** Returns what is known now and makes sure the rest is asked for. */
  want(kind: ReferenceKind, id: string): ResolvedReference | undefined {
    const key = keyOf(kind, id)
    const known = this.cache.get(key)
    if (known || this.inflight.has(key) || this.waiting.has(key)) return known
    this.waiting.set(key, { kind, id })
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), this.delayMs)
    return undefined
  }

  /** Forgets every answer (permissions may have changed) and asks again for what is on screen. */
  refresh(): void {
    this.generation += 1
    this.failed.clear()
    this.attempts = 0
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    const again = [
      ...Array.from(this.cache.values()).map((r) => ({ kind: r.kind, id: r.id })),
      // Asked for before the refresh and not answered yet: asked again, the old answer is dropped.
      ...Array.from(this.inflight).map((key) => {
        const [kind, ...rest] = key.split(':')
        return { kind: kind as ReferenceKind, id: rest.join(':') }
      }),
    ]
    this.cache.clear()
    this.inflight.clear()
    for (const item of again) this.want(item.kind, item.id)
    this.version += 1
    for (const listener of this.listeners) listener()
  }

  private scheduleRetry(generation: number): void {
    if (this.retryTimer || this.attempts >= RETRIES) return
    const wait = this.retryDelayMs * 2 ** this.attempts
    this.attempts += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (generation !== this.generation) return
      const again = Array.from(this.failed.entries())
      this.failed.clear()
      for (const [key] of again) this.cache.delete(key)
      for (const [, item] of again) this.want(item.kind, item.id)
      this.version += 1
      for (const listener of this.listeners) listener()
    }, wait)
  }

  private async flush(): Promise<void> {
    this.timer = null
    const batch = Array.from(this.waiting.entries()).slice(0, 100)
    for (const [key] of batch) {
      this.waiting.delete(key)
      this.inflight.add(key)
    }
    if (batch.length === 0) return
    const generation = this.generation
    try {
      const answers = await this.fetchAll(batch.map(([, item]) => item))
      if (generation !== this.generation) return
      for (const answer of answers) this.cache.set(keyOf(answer.kind, answer.id), answer)
    } catch {
      if (generation !== this.generation) return
      // Unanswered items render as unavailable meanwhile (a neutral chip, never a stale title); the batch is asked
      // again a few times with a growing wait, and then on the next refresh.
      for (const [key, item] of batch) {
        if (!this.cache.has(key)) this.cache.set(key, { kind: item.kind, id: item.id, available: false })
        this.failed.set(key, item)
      }
      this.scheduleRetry(generation)
    } finally {
      if (generation === this.generation) {
        for (const [key] of batch) this.inflight.delete(key)
        this.version += 1
        for (const listener of this.listeners) listener()
      }
    }
    if (this.waiting.size > 0 && !this.timer) this.timer = setTimeout(() => void this.flush(), this.delayMs)
  }
}
