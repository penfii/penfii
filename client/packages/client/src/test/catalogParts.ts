import type { PartName } from '../i18n/catalog'

/** Every catalog part: the record is complete when it type-checks, so a new part cannot be left out of the tests. */
const parts: Record<PartName, true> = { automation: true, webhookGuide: true }
export const PART_NAMES = Object.keys(parts) as PartName[]
