import { useRef } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { ShortMarkdownField, ShortMarkdownView } from '../markdown-editor/ShortField'
import type { MarkdownEditorHandle } from '../markdown-editor/types'
import { fillExamples, idVariablesIn } from './exampleValues'
import type { Examples } from './useExamples'
import { variableLabel } from './model'

/**
 * An action's text as the short Markdown field with the same variable picker as `VariableText` (PFI-106). A variable goes in
 * at the caret as one undo step. Preview shows the text with example values (nothing is read, run or sent), read the way the
 * action's `format` says: Markdown by the shared Renderer, plain as the literal text. The examples are in the screen's
 * language and follow the rule's Project when it has one (`useExamples`); a variable a run fills with an id says so, and
 * names the variable that gives the name where there is one (PFI-118). The examples change nothing in the rule.
 */
export function MarkdownVariableText({ label, value, onChange, variables, format, examples }: {
  label: string
  value: string
  onChange: (value: string) => void
  variables: readonly string[]
  format: 'plain' | 'markdown'
  examples: Examples
}) {
  const { t } = useI18n()
  const field = useRef<MarkdownEditorHandle>(null)
  const insert = (name: string) => {
    const added = `{{${name}}}`
    if (field.current) field.current.insertText(added)
    else onChange(value + added)
  }
  return (
    <div className="field automation-markdown-field">
      <span className="field-label">{label}</span>
      <div className="automation-variable-field">
        <ShortMarkdownField
          ref={field}
          label={label}
          value={value}
          onChange={onChange}
          preview={(source) => (format === 'markdown'
            ? <ShortMarkdownView source={fillExamples(source, examples.context)} />
            : <p className="automation-preview-plain">{fillExamples(source, examples.context)}</p>)}
        />
        <select aria-label={t('automation.variable.insert')} value="" onChange={(event) => { if (event.target.value) insert(event.target.value) }}>
          <option value="">{t('automation.variable.insert')}</option>
          {variables.map((name) => {
            const key = variableLabel(name)
            return <option key={name} value={name}>{key ? `${t(key)} · ${name}` : name}</option>
          })}
        </select>
      </div>
      {value.trim() !== '' ? (
        <div className="automation-example-box" data-example-preview="">
          <small className="hint">{t('automation.preview.exampleTitle')}</small>
          {format === 'markdown' ? <ShortMarkdownView source={fillExamples(value, examples.context)} /> : <p className="automation-preview-plain">{fillExamples(value, examples.context)}</p>}
          <small className="hint" data-example-context="">{examples.project ? t('automation.example.context', { project: examples.project }) : t('automation.example.contextNone')}</small>
          {idVariablesIn(value).map(({ variable, name }) => (
            <small key={variable} className="hint" data-example-id="">
              {name ? t('automation.example.idNamed', { variable: `{{${variable}}}`, name: `{{${name}}}` }) : t('automation.example.idOnly', { variable: `{{${variable}}}` })}
            </small>
          ))}
        </div>
      ) : null}
      <small className="field-hint">{t('automation.preview.exampleNote')}</small>
    </div>
  )
}
