import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { ProjectBoard, TicketTemplate } from '@penfii/contracts'
import { api } from '../../api'
import { queries } from '../../data/queries'
import { useI18n } from '../../i18n/I18nProvider'
import { formSignature, fromTemplateValues, templateValues, type Form } from './createFormModel'
import type { CreateContext } from './panelParam'
import { appendDescription, applyTemplate, clearTemplate, defaultTemplate, type Skipped, type TemplateValues } from './templateApply'

/** The ticket templates of the create form (PFI-150): the menu's choices, the default at the start, and what to say about them. */
export function useCreateTemplates({ projectId, context, board, fresh, latest, baseline, savedSignature, setForm, reseed }: {
  projectId: string
  context: CreateContext
  board: ProjectBoard
  /** False when the form opened from a kept draft: that comes back as it was left. */
  fresh: boolean
  latest: MutableRefObject<{ form: Form }>
  baseline: MutableRefObject<Form>
  savedSignature: MutableRefObject<string>
  setForm: Dispatch<SetStateAction<Form>>
  reseed: () => void
}) {
  const { t } = useI18n()
  const templates = useQuery(queries.ticketTemplates(projectId))
  type TemplateNotes = { message: string; skipped: Skipped[]; descriptionKept: boolean; stripped: number; templateId: string | null }
  const [templateNotes, setTemplateNotes] = useState<TemplateNotes | null>(null)
  const defaultTried = useRef(false)
  /** What each template-fillable field is without a template: the values the form first opened with. */
  const plain = useRef<TemplateValues>(templateValues(baseline.current))

  /** The template's values put into the form (an earlier template's untouched ones go back first); the notes say what was left out. */
  function applyChosen(template: TicketTemplate, how: 'chosen' | 'default' | 'asked') {
    const fill = (form: Form) => {
      const result = applyTemplate({
        template,
        form: templateValues(form),
        provenance: { filled: form.templateFilled, touched: form.templateTouched },
        defaults: plain.current,
        estimateAllowed: form.kind === 'TASK' && (board.estimateUnit ?? 'NONE') !== 'NONE',
      })
      const filled: Form = { ...form, ...fromTemplateValues(result.values), templateId: template.id, templateName: template.name, templateFilled: result.filled }
      return { result, filled }
    }
    const current = latest.current.form
    const { result, filled: next } = fill(current)
    // A template's estimate has nowhere to go on an Epic or a Subtask; that is not worth a note.
    const skipped = result.skipped.filter((item) => !(item.field === 'estimate' && current.kind !== 'TASK'))
    if (how !== 'chosen') {
      // The default (or the template asked for) is the form's start, not an edit: closing it unchanged keeps no draft.
      // The start is the template on the form as it opened: what was typed before it arrived stays the person's own.
      baseline.current = fill(baseline.current).filled
      savedSignature.current = formSignature(baseline.current, 0)
    }
    setForm(next)
    reseed()
    setTemplateNotes({
      message: t(how === 'default' ? 'templates.appliedDefault' : 'templates.applied', { name: template.name }),
      skipped,
      descriptionKept: result.descriptionKept,
      stripped: result.stripped,
      templateId: template.id,
    })
  }

  // The last choice in the menu is the one that counts: an earlier one that is read after it changes nothing.
  const choice = useRef(0)

  async function chooseTemplate(template: TicketTemplate) {
    const mine = ++choice.current
    try {
      // Read again: it may have been changed or deleted since the menu was loaded.
      const read = await api.getTicketTemplate(template.id)
      if (mine === choice.current) applyChosen(read, 'chosen')
    } catch (cause) {
      if (mine !== choice.current) return
      if (isApiError(cause) && cause.code === 'not_found') {
        setTemplateNotes({ message: t('templates.gone', { name: template.name }), skipped: [], descriptionKept: false, stripped: 0, templateId: null })
        void templates.refetch()
      } else applyChosen(template, 'chosen')
    }
  }

  function withoutTemplate() {
    choice.current += 1
    const current = latest.current.form
    const values = clearTemplate(templateValues(current), { filled: current.templateFilled, touched: current.templateTouched }, plain.current)
    setForm({ ...current, ...fromTemplateValues(values), templateId: null, templateName: null, templateFilled: [] })
    reseed()
    setTemplateNotes({ message: t('templates.removed'), skipped: [], descriptionKept: false, stripped: 0, templateId: null })
  }

  function addTemplateFormat() {
    const template = templates.data?.find((item) => item.id === latest.current.form.templateId)
    if (!template) return
    const appended = appendDescription(latest.current.form.descriptionMd, template)
    setForm((current) => ({ ...current, descriptionMd: appended.text }))
    reseed()
    setTemplateNotes((current) => (current ? { ...current, descriptionKept: false, stripped: appended.stripped } : current))
  }

  // The default template starts a fresh form once. A kept draft is not a fresh form: it comes back as it was left.
  useEffect(() => {
    if (defaultTried.current || !templates.isSuccess) return
    defaultTried.current = true
    if (!fresh) return
    // A template asked for by name (Quick jump) starts the form in the default's place; one that is gone falls back to the default.
    const asked = context.templateId ? templates.data.find((item) => item.id === context.templateId) : undefined
    const found = asked ?? defaultTemplate(templates.data)
    if (found) applyChosen(found, asked ? 'asked' : 'default')
    // Once, when the list first arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templates.isSuccess])

  return {
    list: templates.data,
    failed: templates.isError,
    retry: () => void templates.refetch(),
    notes: templateNotes,
    choose: chooseTemplate,
    none: withoutTemplate,
    addFormat: addTemplateFormat,
  }
}

export type CreateTemplatesState = ReturnType<typeof useCreateTemplates>
