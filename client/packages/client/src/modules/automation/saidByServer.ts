import type { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { FIELDS } from './model'
import { PARAM_LABELS } from './summary'

// UI-1-S-11/S-13: the server sends an English sentence with a code; the web app says the sentence in the person's language.

type I18n = Pick<ReturnType<typeof useI18n>, 't' | 'has'>

/** The text of `key` when this build knows it, else what the server said. */
function known(key: string, fallback: string, { t, has }: I18n, values?: Record<string, string>): string {
  return has(key) ? t(key, values) : fallback
}

export function saidProblem(problem: { message: string; textCode?: string; textValues?: Record<string, string> }, i18n: I18n): string {
  if (!problem.textCode) return problem.message
  const values = { ...problem.textValues }
  // A field or an operator is named as the editor names it.
  const field = FIELDS.find((item) => item.id === values.field)
  if (field) values.field = i18n.t(field.label)
  if (values.operator) values.operator = known(`automation.op.${values.operator}`, values.operator, i18n)
  return known(`automation.said.${problem.textCode}`, problem.message, i18n, values)
}

export function saidNote(note: string, code: string | undefined, i18n: I18n): string {
  return code ? known(`automation.note.${code}`, note, i18n) : note
}

/** Where in the rule a JSON pointer points, in the editor's words ("Branch 1 · Action 2 · Assignee"). */
export function placeOf(pointer: string, i18n: I18n): string {
  const parts = pointer.split('/').slice(1)
  const places: string[] = []
  const say = (key: MessageKey, vars?: Record<string, number>) => places.push(i18n.t(key, vars))
  for (let at = 0; at < parts.length; at += 1) {
    const part = parts[at]!
    const next = parts[at + 1]
    if (part === 'branches' && next !== undefined) say('automation.place.branch', { n: Number(next) + 1 })
    else if (part === 'actions' && next !== undefined) say('automation.place.action', { n: Number(next) + 1 })
    else if (part === 'when' || part === 'trigger' || part === 'settings' || part === 'scope' || part === 'search') say(`automation.place.${part}`)
    else if (part === 'params' && next !== undefined && PARAM_LABELS[next]) say(PARAM_LABELS[next])
  }
  return places.join(' · ')
}
