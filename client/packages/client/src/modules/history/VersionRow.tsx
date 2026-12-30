import type { ReactNode } from 'react'
import { useI18n } from '../../i18n/I18nProvider'

export type HistoryEntry = {
  /** As the address names it: a version number, a revision number, `r` and the id of an automatic record, or `current`. */
  id: string
  label: string
  /** Who and when. */
  detail: ReactNode
  current?: boolean
  first?: boolean
  /** Kept by itself, not made by a person (PFI-357). */
  auto?: boolean
  /** A line between the name and who and when, for example a new title. */
  note?: ReactNode
}

/** One record of the list: the chosen one and the one it is compared with are told apart by more than colour. */
export function VersionRow({ entry, selected, base, onSelect }: { entry: HistoryEntry; selected: boolean; base: boolean; onSelect: (id: string) => void }) {
  const { t } = useI18n()
  return (
    <li>
      <button type="button" className={`hview-entry${base ? ' is-base' : ''}`} aria-current={selected ? 'true' : undefined} onClick={() => onSelect(entry.id)}>
        <span className="hview-entry-name">
          <strong>{entry.label}</strong>
          {entry.current ? <span className="hview-badge">{t('history.current')}</span> : null}
          {entry.auto ? <span className="hview-badge">{t('history.auto')}</span> : null}
          {entry.first ? <span className="hview-badge">{t('history.firstBadge')}</span> : null}
          {base ? <span className="hview-badge hview-badge-base">{t('history.base')}</span> : null}
        </span>
        {entry.note ? <span className="hview-entry-note">{entry.note}</span> : null}
        <span className="hview-entry-detail">{entry.detail}</span>
      </button>
    </li>
  )
}
