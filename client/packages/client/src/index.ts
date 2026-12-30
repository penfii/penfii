import { Suspense, createElement, forwardRef, lazy } from 'react'
import type { MarkdownEditorHandle, MarkdownEditorProps } from './modules/markdown-editor/types'

import { withTexts } from './i18n/withTexts'

export { App } from './app/App'
export { claimTab } from './app/tabDrafts'
/** Removes the Doc drafts past their time (PFI-307); call once, after `claimTab`. */
export const sweepExpiredDocDrafts = (): Promise<void> => import('./modules/docs/draftSweep').then((module) => module.sweepExpiredDocDrafts())
export { startDisplay } from './design/display'
export { startPushOwner } from './app/userBoundary'
export { loadPreview } from './preview/load'
export { loadInitialCatalog } from './i18n/catalog'
export type { MarkdownEditorProps, MarkdownEditorHandle } from './modules/markdown-editor/types'
export { hasRestricted, restrictedCount, dropStaleRestricted } from './modules/markdown-editor/restricted'
export { encodeDraft, decodeDraft } from './modules/markdown-editor/draft'
export type { MarkdownDraft, DecodedDraft } from './modules/markdown-editor/draft'
export { markdownContextOf } from './modules/markdown-editor/types'

const loadEditor = withTexts(() => import('./modules/markdown-editor/MarkdownEditor'), 'MarkdownEditor')
const LazyMarkdownEditor = lazy(async () => ({ default: (await loadEditor()).MarkdownEditor }))

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(function MarkdownEditor(props, ref) {
  return createElement(Suspense, null, createElement(LazyMarkdownEditor, { ...props, ref }))
})
