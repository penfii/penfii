import { use, type ComponentType } from 'react'

type Tracked<T> = Promise<T> & { status?: 'fulfilled' | 'rejected'; value?: T; reason?: unknown }

/**
 * A component loaded on first use, like `React.lazy`, that can also be loaded ahead (`preload`). Once loaded, it renders at
 * once: `React.lazy` suspends on its first render even when the module is already there, and a suspension in a boundary that
 * is showing hides the whole screen for a moment. The promise carries its own status, which `use` reads without waiting.
 *
 * A load is tried twice. One that still fails is reported only by a render that waited for it, to its error boundary, as
 * `React.lazy` does. A load no render used yet (a preload cut off by leaving the page, or one the network lost) is
 * forgotten, so the next use loads the module again.
 */
export function preloadable<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  let promise: Tracked<M> | undefined
  /** The load a render has waited for. */
  let rendered: Promise<M> | undefined
  const preload = (): Promise<M> => {
    if (!promise) {
      // One more try before a failure counts: a load cut off by leaving the page is not reported by the page being left,
      // and one the network lost once is not reported to a screen that a second try would have drawn.
      const tracked: Tracked<M> = load().catch(() => load())
      promise = tracked
      // The handlers return nothing: returning the promise itself would hand its failure on to a promise nobody waits for.
      tracked.then(
        (value) => {
          tracked.status = 'fulfilled'
          tracked.value = value
        },
        (reason: unknown) => {
          tracked.status = 'rejected'
          tracked.reason = reason
          if (rendered !== tracked && promise === tracked) promise = undefined
        },
      )
    }
    return promise
  }
  function Preloadable(props: Record<string, unknown>) {
    const loading = preload()
    rendered = loading
    const Component = use(loading)[name] as ComponentType<Record<string, unknown>>
    return <Component {...props} />
  }
  return Object.assign(Preloadable, { preload })
}
