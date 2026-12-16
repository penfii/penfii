import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import type { FieldNeed } from './ui'
import './multiSelect.css'

export type MultiSelectOption = { value: string; label: string; hint?: string }

/** From this many options on, the list is searched rather than read through (responsive contract §6). */
export const SEARCH_FROM = 12

/**
 * The common searchable multi-select (PFI-089): what is chosen shows as removable chips above a list of options. Past
 * {@link SEARCH_FROM} options a search field filters the list. The list is a `listbox` (`aria-multiselectable`): arrows
 * move, Enter or Space chooses or removes, Home and End jump; Backspace in an empty search removes the last chip. It
 * takes the same field states as `Field` (need, read-only, error) and shows an empty or failed list in words.
 */
export function MultiSelect({
  label,
  options,
  value,
  onChange,
  need,
  readOnly = false,
  error,
  hint,
  emptyText,
}: {
  label: string
  options: readonly MultiSelectOption[]
  value: readonly string[]
  onChange: (next: string[]) => void
  need?: FieldNeed
  readOnly?: boolean
  error?: string | null
  hint?: string
  /** Shown when there is nothing to choose from at all. */
  emptyText?: string
}) {
  const { t } = useI18n()
  const listId = useId()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const list = useRef<HTMLUListElement>(null)
  const chosen = new Set(value)
  const searchable = options.length >= SEARCH_FROM
  const shown = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return needle ? options.filter((option) => option.label.toLocaleLowerCase().includes(needle)) : options
  }, [options, query])
  const at = Math.min(active, Math.max(shown.length - 1, 0))
  const byValue = new Map(options.map((option) => [option.value, option]))
  const state = [need ? t(`field.need.${need}`) : null, readOnly ? t('field.readOnly') : null].filter(Boolean).join(' · ')
  const describedBy = [hint ? `${listId}-hint` : null, error ? `${listId}-error` : null].filter(Boolean).join(' ') || undefined

  const toggle = (option: MultiSelectOption) => {
    if (readOnly) return
    onChange(chosen.has(option.value) ? value.filter((item) => item !== option.value) : [...value, option.value])
  }
  const move = (index: number) => {
    const next = (index + shown.length) % shown.length
    setActive(next)
    list.current?.querySelectorAll<HTMLElement>('[role="option"]')[next]?.scrollIntoView?.({ block: 'nearest' })
  }
  const onKey = (event: KeyboardEvent) => {
    if (shown.length === 0) return
    const keys: Record<string, () => void> = {
      ArrowDown: () => move(at + 1),
      ArrowUp: () => move(at - 1),
      Home: () => move(0),
      End: () => move(shown.length - 1),
      Enter: () => toggle(shown[at]),
    }
    // Space chooses in the list; in the search field it is a letter.
    if (event.key === ' ' && event.target === list.current) keys[' '] = () => toggle(shown[at])
    const run = keys[event.key]
    if (!run) return
    event.preventDefault()
    run()
  }

  return (
    <div className={['multi-select', readOnly ? 'is-readonly' : null].filter(Boolean).join(' ')}>
      <div className={['field', need ? `is-${need}` : null, readOnly ? 'is-readonly' : null, error ? 'is-invalid' : null].filter(Boolean).join(' ')}>
        <span className="field-label" id={`${listId}-label`}>
          {label}
          {state ? <small className="field-state">{state}</small> : null}
        </span>
        {searchable && !readOnly ? (
          <input
            type="search"
            role="combobox"
            aria-labelledby={`${listId}-label`}
            aria-expanded="true"
            aria-controls={listId}
            aria-required={need === 'required' || undefined}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            aria-activedescendant={shown.length > 0 ? `${listId}-${String(at)}` : undefined}
            placeholder={t('multiSelect.search')}
            value={query}
            onChange={(event) => { setQuery(event.target.value); setActive(0) }}
            onKeyDown={(event) => {
              if (event.key === 'Backspace' && query === '' && value.length > 0) {
                event.preventDefault()
                onChange(value.slice(0, -1))
                return
              }
              onKey(event)
            }}
          />
        ) : null}
        {hint ? <small id={`${listId}-hint`} className="field-hint">{hint}</small> : null}
      </div>
      {/* The choice is read under its label, not above it (PR-04). */}
      {value.length > 0 ? (
        <ul className="multi-select-chips" aria-label={t('multiSelect.chosen', { label })}>
          {value.map((item) => (
            <li key={item}>
              <span>{byValue.get(item)?.label ?? item}</span>
              {readOnly ? null : (
                <button type="button" aria-label={t('multiSelect.remove', { name: byValue.get(item)?.label ?? item })} onClick={() => onChange(value.filter((other) => other !== item))}>×</button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {options.length === 0 ? (
        <p className="hint">{emptyText ?? t('multiSelect.empty')}</p>
      ) : shown.length === 0 ? (
        <p className="hint" role="status">{t('multiSelect.noMatch', { query: query.trim() })}</p>
      ) : (
        <ul
          ref={list}
          id={listId}
          role="listbox"
          aria-labelledby={`${listId}-label`}
          aria-describedby={describedBy}
          aria-required={need === 'required' || undefined}
          aria-invalid={error ? true : undefined}
          aria-multiselectable="true"
          aria-readonly={readOnly || undefined}
          aria-activedescendant={`${listId}-${String(at)}`}
          tabIndex={searchable && !readOnly ? -1 : 0}
          className="multi-select-list"
          onKeyDown={onKey}
        >
          {shown.map((option, index) => (
            <li
              key={option.value}
              id={`${listId}-${String(index)}`}
              role="option"
              aria-selected={chosen.has(option.value)}
              aria-disabled={readOnly || undefined}
              className={[index === at ? 'is-active' : null, chosen.has(option.value) ? 'is-chosen' : null].filter(Boolean).join(' ') || undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { setActive(index); toggle(option) }}
            >
              <span className="multi-select-check" aria-hidden="true">{chosen.has(option.value) ? '✓' : ''}</span>
              <span>{option.label}</span>
              {option.hint ? <small className="hint">{option.hint}</small> : null}
            </li>
          ))}
        </ul>
      )}
      {error ? <small id={`${listId}-error`} className="field-error field-error-block" role="alert">{error}</small> : null}
    </div>
  )
}
