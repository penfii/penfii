import { initialLocale } from './locale'
import type { Catalog, Locale } from './messages'

/**
 * The texts of each language are separate chunks: a visitor downloads the one they read, and the other
 * only when they switch to it. A catalog that has been loaded is kept here so `t` stays synchronous.
 */
const loaders: Record<Locale, () => Promise<Partial<Catalog>>> = {
  'ko-KR': () => import('./messages.ko').then((module) => module.ko),
  'en-US': () => import('./messages.en').then((module) => module.en),
}

/**
 * Texts of screens that are not the first screen are catalog parts: their own chunks, loaded when the screen is first
 * opened (`CatalogPart`) and merged into the catalog of the language. Both languages' parts are fetched one at a time,
 * only the one in use. The main catalog is part of the first load, so it holds only what the first load can draw: the
 * frame, sign-in, connection and load failures, shared errors, leaving unsaved work, the Workspace list and home. Every
 * other text goes into `pages` (the pages and panels loaded later, `lazyWithTexts`) or into the part of its own screen.
 * `firstLoadTexts.test.ts` fails when a file of the first load uses a text that is not in the main catalog.
 */
export type PartName = 'pages' | 'automation' | 'webhookGuide' | 'lifecycle' | 'workflowEditor' | 'templates' | 'timeline' | 'report' | 'consent' | 'pdf' | 'audit'
type Part = Partial<Catalog>
const partLoaders: Record<PartName, Record<Locale, () => Promise<Part>>> = {
  pages: {
    'ko-KR': () => import('./pages.ko').then((module) => module.pagesKo),
    'en-US': () => import('./pages.en').then((module) => module.pagesEn),
  },
  automation: {
    'ko-KR': () => import('../modules/automation/screenMessages').then((module) => module.automationScreenKo),
    'en-US': () => import('../modules/automation/screenMessages.en').then((module) => module.automationScreenEn),
  },
  webhookGuide: {
    'ko-KR': () => import('../modules/conversations/webhookGuideScreenMessages').then((module) => module.webhookGuideScreenKo),
    'en-US': () => import('../modules/conversations/webhookGuideScreenMessages.en').then((module) => module.webhookGuideScreenEn),
  },
  lifecycle: {
    'ko-KR': () => import('../modules/spaces/lifecycleScreenMessages').then((module) => module.lifecycleScreenKo),
    'en-US': () => import('../modules/spaces/lifecycleScreenMessages.en').then((module) => module.lifecycleScreenEn),
  },
  workflowEditor: {
    'ko-KR': () => import('../modules/work/workflowEditorScreenMessages').then((module) => module.workflowEditorScreenKo),
    'en-US': () => import('../modules/work/workflowEditorScreenMessages.en').then((module) => module.workflowEditorScreenEn),
  },
  templates: {
    'ko-KR': () => import('../modules/work/templateScreenMessages').then((module) => module.templateScreenKo),
    'en-US': () => import('../modules/work/templateScreenMessages.en').then((module) => module.templateScreenEn),
  },
  timeline: {
    'ko-KR': () => import('../modules/work/timelineMessages').then((module) => module.timelineKo),
    'en-US': () => import('../modules/work/timelineMessages.en').then((module) => module.timelineEn),
  },
  report: {
    'ko-KR': () => import('../modules/work/reportMessages').then((module) => module.reportKo),
    'en-US': () => import('../modules/work/reportMessages.en').then((module) => module.reportEn),
  },
  consent: {
    'ko-KR': () => import('../pages/consentScreenMessages').then((module) => module.consentScreenKo),
    'en-US': () => import('../pages/consentScreenMessages.en').then((module) => module.consentScreenEn),
  },
  pdf: {
    'ko-KR': () => import('../modules/files/pdfScreenMessages').then((module) => module.pdfScreenKo),
    'en-US': () => import('../modules/files/pdfScreenMessages.en').then((module) => module.pdfScreenEn),
  },
  audit: {
    'ko-KR': () => import('../modules/admin/auditScreenMessages').then((module) => module.auditScreenKo),
    'en-US': () => import('../modules/admin/auditScreenMessages.en').then((module) => module.auditScreenEn),
  },
}

const loaded: Partial<Record<Locale, Catalog>> = {}
const partsIn: Record<Locale, Partial<Record<PartName, Part>>> = { 'ko-KR': {}, 'en-US': {} }
const partsPending: Record<Locale, Partial<Record<PartName, Promise<void>>>> = { 'ko-KR': {}, 'en-US': {} }
/** Parts some screen has asked for: a language that is loaded later gets them with its catalog, so switching never shows a key. */
const wanted = new Set<PartName>()
const pending: Partial<Record<Locale, Promise<Catalog>>> = {}

/** The catalog of a language that is already loaded, or `undefined` while it still has to be fetched. */
export function loadedCatalog(locale: Locale): Catalog | undefined {
  return loaded[locale]
}

/** Whether the texts of a part are in the catalog of this language. */
export function partLoaded(locale: Locale, name: PartName): boolean {
  return partsIn[locale][name] !== undefined
}

/** Fetches a part (once) and merges it into the catalog of the language, whether that is loaded yet or not. */
export function loadCatalogPart(locale: Locale, name: PartName): Promise<void> {
  wanted.add(name)
  if (partLoaded(locale, name)) return Promise.resolve()
  partsPending[locale][name] ??= partLoaders[name][locale]().then(
    (part) => {
      partsIn[locale][name] = part
      const catalog = loaded[locale]
      if (catalog) Object.assign(catalog, part)
    },
    (error: unknown) => {
      delete partsPending[locale][name]
      throw error
    },
  )
  return partsPending[locale][name]
}

export function loadCatalog(locale: Locale): Promise<Catalog> {
  const have = loaded[locale]
  if (have) return Promise.resolve(have)
  pending[locale] ??= loaders[locale]().then(
    async (base) => {
      // The parts some screen has asked for come with it, so a language chosen later never shows their keys.
      await Promise.all([...wanted].map((name) => loadCatalogPart(locale, name).catch(() => undefined)))
      // A copy: parts are merged into it, and the module's own object stays what the file says.
      const catalog = { ...base } as Catalog
      for (const part of Object.values(partsIn[locale])) Object.assign(catalog, part)
      loaded[locale] = catalog
      return catalog
    },
    (error: unknown) => {
      // A failed fetch must not be remembered: the next try asks the network again.
      delete pending[locale]
      throw error
    },
  )
  return pending[locale]
}

/** Fetches the catalog of the language the app starts in, so the first render already has its texts. */
export function loadInitialCatalog(): Promise<Catalog> {
  return loadCatalog(initialLocale())
}
