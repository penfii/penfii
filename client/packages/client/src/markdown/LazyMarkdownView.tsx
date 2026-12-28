import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useConnectionState } from '../realtime/connectionStatus'
import { importMarkdownView } from './importMarkdownView'
import type { MarkdownViewProps } from './MarkdownView'
import { plainFallback } from './plainFallback'

/*
 * The shared Renderer, loaded on first use. Not `React.lazy`: that keeps a failed load for good, and a rejection takes the
 * screen with it. Here a chunk that could not be fetched leaves the text as typed, and is asked for again when the next
 * body is shown or the connection changes. (An engine that keeps the failure of an `import()` stays with the text until
 * the page is loaded again.)
 */
type View = typeof import('./MarkdownView').MarkdownView

let view: View | undefined
let loading: Promise<void> | undefined
let failed = false
const listeners = new Set<() => void>()
const changed = () => listeners.forEach((listener) => listener())
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function loadMarkdownView(): Promise<void> {
  if (view) return Promise.resolve()
  loading ??= importMarkdownView().then(
    (module) => { view = module.MarkdownView },
    () => { failed = true },
  ).then(() => {
    loading = undefined
    changed()
  })
  return loading
}

/** `pending` stands while the first load is on its way; the text as typed stands for a load that failed. */
export function LazyMarkdownView({ pending, ...props }: MarkdownViewProps & { pending?: ReactNode }) {
  const Loaded = useSyncExternalStore(subscribe, () => view)
  const lost = useSyncExternalStore(subscribe, () => failed)
  const connection = useConnectionState()
  // Seen when this body was first shown: a failure from before is not this body's `pending`.
  const [asked] = useState(() => !lost)
  useEffect(() => {
    void loadMarkdownView()
  }, [connection])
  if (Loaded) return <Loaded {...props} />
  if (!lost && asked && pending !== undefined) return <>{pending}</>
  return <div className="md-body md-pending" data-context={props.context}>{plainFallback(props.source)}</div>
}
