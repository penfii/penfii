import type { ko } from './messages.ko'
import type { pagesKo } from './pages.ko'
import type { automationScreenKo } from '../modules/automation/screenMessages'
import type { webhookGuideScreenKo } from '../modules/conversations/webhookGuideScreenMessages'
import type { lifecycleScreenKo } from '../modules/spaces/lifecycleScreenMessages'
import type { workflowEditorScreenKo } from '../modules/work/workflowEditorScreenMessages'
import type { templateScreenKo } from '../modules/work/templateScreenMessages'
import type { timelineKo } from '../modules/work/timelineMessages'
import type { reportKo } from '../modules/work/reportMessages'
import type { consentScreenKo } from '../pages/consentScreenMessages'
import type { pdfScreenKo } from '../modules/files/pdfScreenMessages'
import type { auditScreenKo } from '../modules/admin/auditScreenMessages'

export const LOCALE_STORAGE_KEY = 'penfii.locale'

export type Locale = 'ko-KR' | 'en-US'

/**
 * Every text key. The Korean catalog and its lazy parts (see `catalog.ts`) define the set; the English ones must have exactly the same keys.
 * A key of a part is only in the catalog once the part is loaded (`CatalogPart`).
 */
export type MessageKey =
  | keyof typeof ko
  | keyof typeof pagesKo
  | keyof typeof automationScreenKo
  | keyof typeof webhookGuideScreenKo
  | keyof typeof lifecycleScreenKo
  | keyof typeof workflowEditorScreenKo
  | keyof typeof templateScreenKo
  | keyof typeof timelineKo
  | keyof typeof reportKo
  | keyof typeof consentScreenKo
  | keyof typeof pdfScreenKo
  | keyof typeof auditScreenKo

export type Catalog = Record<MessageKey, string>

export function isLocale(value: string | null): value is Locale {
  return value === 'ko-KR' || value === 'en-US'
}
