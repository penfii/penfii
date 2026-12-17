import type { QueryKey } from '@tanstack/react-query'
import type { useI18n } from '../../i18n/I18nProvider'

/**
 * The palette's extension point: another area adds quick actions without the palette knowing it (the Ticket templates of
 * PFI-150 register "New Ticket from a template" here). An extension is a function of where the person is; it returns the
 * commands that apply there, and none for a person who may not use them (a command that cannot be used is not listed).
 * `run` closes the palette, then does its work (typically `navigate`).
 */
export type PaletteContext = {
  workspaceId: string
  /** The Project the person is in, if any. */
  projectId: string | null
  navigate: (to: string) => void
  /** Projects where the person may create Tickets (not archived). */
  writableProjectIds: string[]
  /** Translates a message of the app's catalog. */
  t: ReturnType<typeof useI18n>['t']
  /** The query string of the page the palette opened on (a create form that is already open is there). */
  search: string
  /** What a query of the extension's `load` holds now; `undefined` until it has arrived. */
  cached: <T>(queryKey: QueryKey) => T | undefined
}
/** What an extension needs read while the palette is open: ordinary queries, so they share the cache with the screens that use them. */
export type PaletteLoad = (context: Pick<PaletteContext, 'workspaceId' | 'projectId' | 'writableProjectIds'>) => PaletteQuery[]
/** The options of a query as `queries.*` makes them; the palette hands them to `useQueries` as they are. */
export type PaletteQuery = { queryKey: QueryKey } & Record<string, unknown>
export type PaletteCommand = { id: string; label: string; hint?: string; run: () => void }
export type PaletteExtension = (context: PaletteContext) => PaletteCommand[]

const extensions: PaletteExtension[] = []
const loads = new Map<PaletteExtension, PaletteLoad>()

/**
 * The registry: `add` registers an extension (with `load`, the queries it reads while the palette is open) and returns the
 * function that removes it again; `all` is what the palette asks, and `queries` the reads it starts for them.
 */
export const paletteExtensions = {
  add(extension: PaletteExtension, load?: PaletteLoad): () => void {
    extensions.push(extension)
    if (load) loads.set(extension, load)
    return () => {
      const at = extensions.indexOf(extension)
      if (at >= 0) extensions.splice(at, 1)
      loads.delete(extension)
    }
  },
  all(): readonly PaletteExtension[] {
    return extensions
  },
  queries(context: Parameters<PaletteLoad>[0]): PaletteQuery[] {
    return [...loads.values()].flatMap((load) => load(context))
  },
}
