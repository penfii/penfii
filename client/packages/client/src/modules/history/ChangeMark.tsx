import type { ReactNode } from 'react'
import { useI18n } from '../../i18n/I18nProvider'

export type ChangeKind = 'add' | 'del' | 'mod'

const SIGN: Record<ChangeKind, string> = { add: '+', del: '−', mod: '±' }
const NAME = { add: 'history.added', del: 'history.removed', mod: 'history.changed' } as const

/**
 * A part that differs: a bar, a sign and a word for a screen reader, so that no difference is told by colour alone.
 * `counted` parts are the stops of "previous" and "next change".
 */
export function ChangeMark({ kind, children, action, counted = true }: { kind: ChangeKind; children: ReactNode; action?: ReactNode; counted?: boolean }) {
  const { t } = useI18n()
  return (
    <div className={`hview-row hview-change hview-change-${kind}`} {...(counted ? { 'data-change': '', tabIndex: -1 } : {})}>
      <span className="hview-sign" aria-hidden="true">{SIGN[kind]}</span>
      <div className="hview-change-body">
        <span className="visually-hidden">{t(NAME[kind])}</span>
        {children}
      </div>
      {action}
    </div>
  )
}
