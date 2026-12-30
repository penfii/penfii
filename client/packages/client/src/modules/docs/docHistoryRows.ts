import type { DocRecordSummary, DocVersionSummary } from '@penfii/contracts'

/** One line under the saved page: a Version somebody made, or what a save replaced (PFI-357). */
export type HistoryRow =
  | { kind: 'version'; id: string; revision: number; item: DocVersionSummary }
  | { kind: 'record'; id: string; revision: number; item: DocRecordSummary }
export type HistoryLists = 'versions' | 'records'

const NUMBER = /^[1-9]\d*$/
const RECORD = /^r([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i

/** How the address names what is chosen: a version number, or `r` and the id of a record. */
export const versionOf = (id: string | null): number | null => (id !== null && NUMBER.test(id) ? Number(id) : null)
export const recordOf = (id: string | null): string | null => (id === null ? null : RECORD.exec(id)?.[1] ?? null)
/** Also an id that can be no record's: it is answered as one that is not there. */
export const namesRecord = (id: string | null): boolean => id !== null && id.startsWith('r')

type Paged<T> = { items: readonly T[]; more: boolean }

/**
 * Both lists as one, newest first. Each keeps its own order, and the revision a line holds says which comes first. Where
 * one list has more to read, the lines of the other below that point wait: a gap would read as "nothing was kept here".
 * `older` is what to read for more lines.
 */
export function mergeRows(versions: Paged<DocVersionSummary>, records: Paged<DocRecordSummary>): { rows: HistoryRow[]; older: HistoryLists[] } {
  const rows: HistoryRow[] = []
  let v = 0
  let r = 0
  for (;;) {
    const version = versions.items[v]
    const record = records.items[r]
    const older: HistoryLists[] = [...(!version && versions.more ? ['versions' as const] : []), ...(!record && records.more ? ['records' as const] : [])]
    if (older.length > 0 || (!version && !record)) return { rows, older }
    if (record && (!version || record.sourceRevisionNo > version.sourceRevisionNo)) {
      rows.push({ kind: 'record', id: `r${record.id}`, revision: record.sourceRevisionNo, item: record })
      r += 1
    } else if (version) {
      rows.push({ kind: 'version', id: String(version.versionNo), revision: version.sourceRevisionNo, item: version })
      v += 1
    }
  }
}
