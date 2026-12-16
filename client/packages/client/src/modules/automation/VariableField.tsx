import { useId, useLayoutEffect, useRef } from 'react'
import { Field } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { variableLabel } from './model'

/**
 * A text that may contain `{{variables}}`, with a picker that puts one where the cursor is. Only the variables valid for the rule's
 * trigger are offered; the server checks the text again when the draft is saved or the rule validated.
 */
export function VariableText({ label, value, onChange, variables, multiline = false }: { label: string; value: string; onChange: (value: string) => void; variables: readonly string[]; multiline?: boolean }) {
  const { t } = useI18n()
  const id = useId()
  const box = useRef<HTMLInputElement & HTMLTextAreaElement>(null)
  const caret = useRef<number | null>(null)
  // The picker took the focus; the text still holds the selection. Never used: the end of the text.
  const used = useRef(false)
  const insert = (name: string) => {
    const [start, end] = used.current && box.current ? [box.current.selectionStart ?? value.length, box.current.selectionEnd ?? value.length] : [value.length, value.length]
    const added = `{{${name}}}`
    caret.current = start + added.length
    onChange(value.slice(0, start) + added + value.slice(end))
  }
  // Writing goes on behind the variable.
  useLayoutEffect(() => {
    if (caret.current === null || !box.current) return
    box.current.focus()
    box.current.setSelectionRange(caret.current, caret.current)
    caret.current = null
  }, [value])
  const common = { id, ref: box, value, onFocus: () => { used.current = true } }
  return (
    <Field label={label}>
      <div className="automation-variable-field">
        {multiline ? <textarea {...common} rows={3} onChange={(event) => onChange(event.target.value)} /> : <input {...common} onChange={(event) => onChange(event.target.value)} />}
        <select aria-label={t('automation.variable.insert')} value="" onChange={(event) => { if (event.target.value) insert(event.target.value) }}>
          <option value="">{t('automation.variable.insert')}</option>
          {variables.map((name) => {
            const key = variableLabel(name)
            return <option key={name} value={name}>{key ? `${t(key)} · ${name}` : name}</option>
          })}
        </select>
      </div>
    </Field>
  )
}
