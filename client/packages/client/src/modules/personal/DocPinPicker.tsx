import { useId, useMemo, useState, type KeyboardEvent } from 'react'
import type { DocNode } from '@penfii/contracts'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

/**
 * Finds one of the Project's readable pages by its title and pins it as a key doc. A combobox: type to narrow, ↑/↓ to
 * move through the matches, Enter to choose, Esc to close. Only pages the person can read are listed at all.
 */
export function DocPinPicker({ pages, onPin, autoFocus = false, onDismiss }: { pages: DocNode[]; onPin: (docId: string) => void; autoFocus?: boolean; onDismiss?: () => void }) {
  const { t } = useI18n()
  const listId = useId()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [chosen, setChosen] = useState<DocNode | null>(null)
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return pages.filter((page) => !needle || (page.title || '').toLowerCase().includes(needle)).slice(0, 30)
  }, [pages, query])
  const pick = (page: DocNode) => {
    setChosen(page)
    setQuery(page.title)
    setOpen(false)
  }
  function onKey(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setOpen(true)
      setActive((index) => Math.min(index + 1, matches.length - 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((index) => Math.max(index - 1, 0))
    } else if (event.key === 'Enter' && open && matches[active]) {
      event.preventDefault()
      pick(matches[active])
    } else if (event.key === 'Escape' && open) {
      event.stopPropagation()
      setOpen(false)
    }
  }
  return (
    <div className="planning-form">
      <div className="doc-pin-combo">
        <input
          role="combobox"
          autoFocus={autoFocus}
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && matches[active] ? `${listId}-${matches[active].id}` : undefined}
          aria-label={t('docs.pins.pickDoc')}
          placeholder={t('docs.pins.pickDoc')}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setChosen(null); setOpen(true); setActive(0) }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
        />
        {open ? (
          <ul id={listId} role="listbox" aria-label={t('docs.pins.pickDoc')}>
            {matches.length === 0 ? <li role="option" aria-selected={false} aria-disabled="true">{t('docs.pins.noMatch')}</li> : null}
            {matches.map((page, index) => (
              <li key={page.id} id={`${listId}-${page.id}`} role="option" aria-selected={index === active} onMouseDown={(event) => { event.preventDefault(); pick(page) }}>
                {page.title || t('docs.untitled')}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <Button
        type="button"
        variant="secondary"
        disabled={!chosen}
        onClick={() => {
          if (!chosen) return
          onPin(chosen.id)
          setChosen(null)
          setQuery('')
        }}
      >
        {t('docs.pins.addDoc')}
      </Button>
      {onDismiss ? <Button type="button" variant="ghost" onClick={onDismiss}>{t('cancel')}</Button> : null}
    </div>
  )
}
