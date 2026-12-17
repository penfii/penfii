import { describe, expect, it } from 'vitest'
import type { TicketTemplate } from '@penfii/contracts'
import { appendDescription, applyTemplate, clearTemplate, touch, type Provenance, type TemplateValues } from './templateApply'

const defaults: TemplateValues = { title: '', descriptionMd: '', typeId: null, priority: null, assigneeId: null, labelIds: [], estimate: '' }
const template = (over: Partial<TicketTemplate> = {}): TicketTemplate => ({
  id: 't1', projectId: 'p', name: 'Bug', summary: '', title: '[Bug] ', descriptionMd: '## Steps', typeId: 'ty', priority: 'HIGH', assigneeId: 'u1', labelIds: ['a', 'b'], estimate: '3', isDefault: false, version: 1, createdBy: 'u', createdAt: '', updatedAt: '', unavailable: [], ...over,
} as TicketTemplate)
const none: Provenance = { filled: [], touched: [] }
const apply = (t: TicketTemplate, form = defaults, provenance = none, estimateAllowed = true) => applyTemplate({ template: t, form, provenance, defaults, estimateAllowed })

describe('applying a ticket template', () => {
  it('fills every field the person has not edited and remembers it filled them', () => {
    const result = apply(template())
    expect(result.values).toMatchObject({ title: '[Bug] ', descriptionMd: '## Steps', typeId: 'ty', priority: 'HIGH', assigneeId: 'u1', labelIds: ['a', 'b'], estimate: '3' })
    expect(result.filled).toEqual(['title', 'description', 'typeId', 'priority', 'assigneeId', 'labelIds', 'estimate'])
    expect(result.skipped).toEqual([])
  })

  it('never touches a field the person edited, a cleared one included', () => {
    const form = { ...defaults, title: '', priority: null }
    const result = apply(template(), form, { filled: [], touched: ['title', 'priority'] })
    expect(result.values.title).toBe('')
    expect(result.values.priority).toBeNull()
    expect(result.filled).not.toContain('title')
    expect(result.values.typeId).toBe('ty')
  })

  it('keeps a typed description and says so, and can append the template below it', () => {
    const form = { ...defaults, descriptionMd: 'my words' }
    const result = apply(template(), form, { filled: [], touched: ['description'] })
    expect(result.values.descriptionMd).toBe('my words')
    expect(result.descriptionKept).toBe(true)
    expect(appendDescription('my words\n', template()).text).toBe('my words\n\n## Steps')
  })

  it('changing the template moves only the fields the earlier one filled and the person left alone', () => {
    const first = apply(template())
    const typed = touch({ filled: first.filled, touched: [] }, 'priority')
    const form = { ...first.values, priority: 'LOW' }
    const second = apply(template({ id: 't2', title: '', priority: null, labelIds: ['c'], assigneeId: null }), form, typed)
    expect(second.values.title).toBe('')
    expect(second.values.priority).toBe('LOW')
    expect(second.values.labelIds).toEqual(['c'])
    expect(second.values.assigneeId).toBeNull()
  })

  it('leaves out what cannot be used and counts it, naming a single-choice group', () => {
    const unavailable = [
      { field: 'typeId', code: 'type_unavailable' },
      { field: 'assigneeId', code: 'assignee_unavailable' },
      { field: 'labelIds', code: 'label_group_single', labelIds: ['a', 'b'], groupName: 'Customer' },
    ] as TicketTemplate['unavailable']
    const result = apply(template({ unavailable }))
    expect(result.values.typeId).toBeNull()
    expect(result.values.assigneeId).toBeNull()
    expect(result.values.labelIds).toEqual([])
    expect(result.skipped).toEqual([
      { field: 'typeId', reason: 'type' },
      { field: 'assigneeId', reason: 'assignee' },
      { field: 'labelIds', reason: 'group', groupName: 'Customer', count: 2 },
    ])
  })

  it('skips an estimate where there is none to write, and strips file links and hidden references', () => {
    const result = apply(template({ descriptionMd: 'see [doc](penfii:file/11111111-1111-1111-1111-111111111111) text' }), defaults, none, false)
    expect(result.values.estimate).toBe('')
    expect(result.skipped).toContainEqual({ field: 'estimate', reason: 'estimate' })
    expect(result.values.descriptionMd).toBe('see  text')
    expect(result.stripped).toBe(1)
  })

  it('"without a template" resets only what a template filled', () => {
    const first = apply(template())
    const back = clearTemplate({ ...first.values, title: 'mine' }, { filled: first.filled, touched: ['title'] }, defaults)
    expect(back.title).toBe('mine')
    expect(back.typeId).toBeNull()
    expect(back.labelIds).toEqual([])
  })
})
