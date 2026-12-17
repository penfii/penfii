import type { TicketTemplate } from '@penfii/contracts'
import { dropFileLinks } from '../markdown-editor/references'
import { dropStaleRestricted } from '../markdown-editor/restricted'
import { TEMPLATE_FIELDS, type TemplateField } from './templateFields'

/**
 * Applying a ticket template to the create form (PFI-150). The form keeps, for each field a template can fill, where
 * its value came from: the person typed it (`touched`), a template put it there (`filled`), or neither (the default).
 * A template never touches a field the person edited, a cleared one included; changing or removing the template only
 * moves the fields it filled itself.
 */
/** The part of the form a template fills. */
export type TemplateValues = {
  title: string
  descriptionMd: string
  typeId: string | null
  priority: string | null
  assigneeId: string | null
  labelIds: string[]
  estimate: string
}

/** Where each template-fillable field stands: set by a template, edited by the person. */
export type Provenance = { filled: TemplateField[]; touched: TemplateField[] }

/** A value that could not be put in, with what the person is told (never who or what is behind it). */
export type Skipped = { field: TemplateField; reason: 'type' | 'assignee' | 'labels' | 'group' | 'estimate'; groupName?: string; count?: number }

export type Applied = {
  values: TemplateValues
  filled: TemplateField[]
  skipped: Skipped[]
  /** The person had typed a description, so the template's was not put in. */
  descriptionKept: boolean
  /** Hidden references and file links taken out of the template's description. */
  stripped: number
}

const VALUE_OF: Record<TemplateField, keyof TemplateValues> = {
  title: 'title',
  description: 'descriptionMd',
  typeId: 'typeId',
  priority: 'priority',
  assigneeId: 'assigneeId',
  labelIds: 'labelIds',
  estimate: 'estimate',
}

/** The template's description as it may be inserted: its own hidden references and file links stay with it. */
export function usableDescription(text: string): { text: string; dropped: number } {
  const noRefs = dropStaleRestricted(text)
  const noFiles = dropFileLinks(noRefs.text)
  return { text: noFiles.text, dropped: noRefs.dropped + noFiles.dropped }
}

export function applyTemplate({
  template,
  form,
  provenance,
  defaults,
  estimateAllowed,
}: {
  template: TicketTemplate
  form: TemplateValues
  provenance: Provenance
  /** What each field is without a template. */
  defaults: TemplateValues
  /** A Task in a Project with an estimate unit takes an estimate; anything else does not. */
  estimateAllowed: boolean
}): Applied {
  const touched = new Set(provenance.touched)
  const values: TemplateValues = { ...form }
  // A change of template moves only what the earlier one filled and the person did not touch.
  for (const field of provenance.filled) {
    if (!touched.has(field)) (values as Record<string, unknown>)[VALUE_OF[field]] = defaults[VALUE_OF[field]]
  }
  const filled: TemplateField[] = []
  const skipped: Skipped[] = []
  let descriptionKept = false
  let stripped = 0
  const problems = template.unavailable
  const labelsGone = new Set(problems.filter((problem) => problem.code === 'labels_unavailable').flatMap((problem) => problem.labelIds ?? []))
  for (const field of TEMPLATE_FIELDS) {
    const hasValue =
      field === 'title' ? template.title.trim() !== '' :
      field === 'description' ? template.descriptionMd.trim() !== '' :
      field === 'typeId' ? Boolean(template.typeId) :
      field === 'priority' ? Boolean(template.priority) :
      field === 'assigneeId' ? Boolean(template.assigneeId) :
      field === 'labelIds' ? template.labelIds.length > 0 :
      Boolean(template.estimate)
    if (!hasValue) continue
    if (touched.has(field)) {
      if (field === 'description') descriptionKept = true
      continue
    }
    switch (field) {
      case 'title':
        values.title = template.title
        break
      case 'description': {
        if (values.descriptionMd.trim() !== '') {
          descriptionKept = true
          continue
        }
        const usable = usableDescription(template.descriptionMd)
        stripped = usable.dropped
        values.descriptionMd = usable.text
        break
      }
      case 'typeId':
        if (problems.some((problem) => problem.code === 'type_unavailable')) {
          skipped.push({ field, reason: 'type' })
          continue
        }
        values.typeId = template.typeId ?? null
        break
      case 'priority':
        values.priority = template.priority ?? null
        break
      case 'assigneeId':
        if (problems.some((problem) => problem.code === 'assignee_unavailable')) {
          skipped.push({ field, reason: 'assignee' })
          continue
        }
        values.assigneeId = template.assigneeId ?? null
        break
      case 'labelIds': {
        const single = problems.filter((problem) => problem.code === 'label_group_single')
        const dropped = new Set([...labelsGone, ...single.flatMap((problem) => problem.labelIds ?? [])])
        for (const problem of single) skipped.push({ field, reason: 'group', groupName: problem.groupName ?? '', count: (problem.labelIds ?? []).length })
        if (labelsGone.size > 0) skipped.push({ field, reason: 'labels', count: labelsGone.size })
        const kept = template.labelIds.filter((id) => !dropped.has(id))
        if (kept.length === 0) continue
        values.labelIds = kept
        break
      }
      case 'estimate':
        if (!estimateAllowed || problems.some((problem) => problem.code === 'estimate_unavailable')) {
          skipped.push({ field, reason: 'estimate' })
          continue
        }
        values.estimate = template.estimate ?? ''
        break
    }
    filled.push(field)
  }
  return { values, filled, skipped, descriptionKept, stripped }
}

/** The fields a template filled that the person has not touched go back to their defaults ("without a template"). */
export function clearTemplate(form: TemplateValues, provenance: Provenance, defaults: TemplateValues): TemplateValues {
  const touched = new Set(provenance.touched)
  const values: TemplateValues = { ...form }
  for (const field of provenance.filled) {
    if (!touched.has(field)) (values as Record<string, unknown>)[VALUE_OF[field]] = defaults[VALUE_OF[field]]
  }
  return values
}

/** The kept description plus the template's format below it (the "add the template format below" action). */
export function appendDescription(current: string, template: TicketTemplate): { text: string; stripped: number } {
  const usable = usableDescription(template.descriptionMd)
  const base = current.replace(/\s+$/, '')
  return { text: base === '' ? usable.text : `${base}\n\n${usable.text}`, stripped: usable.dropped }
}

/** The template that opens on a fresh form, if any: the Project's default. */
export function defaultTemplate(templates: readonly TicketTemplate[]): TicketTemplate | null {
  return templates.find((template) => template.isDefault) ?? null
}

/** Marks a field as typed by the person. */
export function touch(provenance: Provenance, field: TemplateField): Provenance {
  if (provenance.touched.includes(field)) return provenance
  return { touched: [...provenance.touched, field], filled: provenance.filled.filter((item) => item !== field) }
}
