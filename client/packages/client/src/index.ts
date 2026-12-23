import { Suspense, createElement, forwardRef, lazy } from 'react'
import type { MarkdownEditorHandle, MarkdownEditorProps } from './modules/markdown-editor/types'

export { App } from './app/App'
export { claimTab } from './app/tabDrafts'
export { startPushOwner } from './app/userBoundary'
export { loadPreview } from './preview/load'
export { loadInitialCatalog } from './i18n/catalog'
export type { MarkdownEditorProps, MarkdownEditorHandle } from './modules/markdown-editor/types'
export { hasRestricted, restrictedCount, dropStaleRestricted } from './modules/markdown-editor/restricted'
export { encodeDraft, decodeDraft } from './modules/markdown-editor/draft'
export type { MarkdownDraft, DecodedDraft } from './modules/markdown-editor/draft'
export { markdownContextOf } from './modules/markdown-editor/types'

const LazyMarkdownEditor = lazy(() => import('./modules/markdown-editor/MarkdownEditor').then((module) => ({ default: module.MarkdownEditor })))

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(function MarkdownEditor(props, ref) {
  return createElement(Suspense, null, createElement(LazyMarkdownEditor, { ...props, ref }))
})
