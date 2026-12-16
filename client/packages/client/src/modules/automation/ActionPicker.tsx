import { useState } from 'react'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { ACTIONS, ACTION_CATEGORIES } from './model'

/** Chooses an action by category or by typing part of its name. The current action is shown; "Change" opens the list. */
export function ActionPicker({ kind, onPick }: { kind: string; onPick: (kind: string) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const current = ACTIONS.find((a) => a.kind === kind)
  const needle = query.trim().toLowerCase()
  if (!open) {
    return (
      <div className="automation-action-picker">
        <strong>{current ? t(current.label) : kind}</strong>
        <Button variant="ghost" onClick={() => setOpen(true)}>{t('automation.action.change')}</Button>
      </div>
    )
  }
  return (
    <div className="automation-action-picker" role="group" aria-label={t('automation.action.kind')}>
      <input aria-label={t('automation.action.search')} placeholder={t('automation.action.search')} value={query} onChange={(event) => setQuery(event.target.value)} autoFocus />
      {ACTION_CATEGORIES.map((category) => {
        const items = ACTIONS.filter((a) => a.category === category && (needle === '' || t(a.label).toLowerCase().includes(needle) || a.kind.includes(needle)))
        if (items.length === 0) return null
        return (
          <section key={category}>
            <h5>{t(`automation.action.category.${category}` as MessageKey)}</h5>
            <ul>
              {items.map((a) => (
                <li key={a.kind}>
                  <Button variant={a.kind === kind ? 'secondary' : 'ghost'} aria-pressed={a.kind === kind} onClick={() => { onPick(a.kind); setOpen(false); setQuery('') }}>{t(a.label)}</Button>
                </li>
              ))}
            </ul>
          </section>
        )
      })}
      {ACTIONS.every((a) => !t(a.label).toLowerCase().includes(needle) && !a.kind.includes(needle)) ? <p className="hint">{t('picker.none')}</p> : null}
      <Button variant="ghost" onClick={() => setOpen(false)}>{t('automation.cancel')}</Button>
    </div>
  )
}
