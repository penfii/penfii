import type { PartName } from '../i18n/catalog'

/** Every catalog part: the record is complete when it type-checks, so a new part cannot be left out of the tests. */
const parts: Record<PartName, true> = { pages: true, automation: true, webhookGuide: true, lifecycle: true, workflowEditor: true, templates: true, timeline: true, report: true, consent: true, pdf: true, audit: true }
export const PART_NAMES = Object.keys(parts) as PartName[]
