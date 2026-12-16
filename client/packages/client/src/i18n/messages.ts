import type { ko } from './messages.ko'
import type { automationScreenKo } from '../modules/automation/screenMessages'
import type { webhookGuideScreenKo } from '../modules/conversations/webhookGuideScreenMessages'

export const LOCALE_STORAGE_KEY = 'penfii.locale'

export type Locale = 'ko-KR' | 'en-US'

/**
 * Every text key. The Korean catalog and its lazy parts (see `catalog.ts`) define the set; the English ones must have exactly the same keys.
 * A key of a part is only in the catalog once the part is loaded (`useCatalogPart`).
 */
export type MessageKey = keyof typeof ko | keyof typeof automationScreenKo | keyof typeof webhookGuideScreenKo

export type Catalog = Record<MessageKey, string>

export function isLocale(value: string | null): value is Locale {
  return value === 'ko-KR' || value === 'en-US'
}
