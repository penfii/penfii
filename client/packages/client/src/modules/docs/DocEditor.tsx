import { useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { formatSize } from '../files/AttachmentList'
import { MarkdownEditor } from '../markdown-editor/MarkdownEditor'
import type { FileProvider, MarkdownEditorHandle, MarkdownEditorProps } from '../markdown-editor/types'
import type { MergeLabels } from '../markdown-editor/mergeText'
import { ConflictMarksBar } from './ConflictMarksBar'
import { DocMarkdown } from './DocMarkdown'
import { pageFileProvider, useDocProviders } from './markdownProviders'
import { showPlace } from './docPlace'
import { scrollParent } from '../markdown-editor/scroll'

type Props = Pick<MarkdownEditorProps, 'value' | 'onChange' | 'onSubmit' | 'onCancel' | 'autoFocus' | 'disabled' | 'onUploadsChange' | 'conflict' | 'initialCaret' | 'invalidateOffers'> & {
  workspaceId: string
  docId?: string
  /** Why files cannot be added here (a template carries none). Without a `docId` the default is "after saving". */
  noFiles?: string
  label?: string
  /** The marker lines of a re-apply that may still be in the text: the bar under the tools counts and walks them (PFI-129). */
  marks?: MergeLabels | null
}

/**
 * Shows the place being written in Preview. Code colouring, diagrams and pictures change the height of what is above it
 * for a moment after it is drawn, so the place is put back while that settles, unless the reader has scrolled meanwhile.
 */
function keepPlace(panel: HTMLElement, source: string, caret: { offset: number; y: number }) {
  const scroller = scrollParent(panel)
  const put = () => {
    showPlace(panel.querySelector('.md-body'), source, caret.offset, caret.y, scroller)
    return scroller.scrollTop
  }
  let expected = put()
  const observer = new ResizeObserver(() => {
    if (Math.abs(scroller.scrollTop - expected) > 2 || panel.hidden) { observer.disconnect(); return }
    expected = put()
  })
  const body = panel.querySelector('.md-body')
  if (body) observer.observe(body)
  setTimeout(() => observer.disconnect(), 1500)
}

export default function DocEditor({ workspaceId, docId, noFiles, label, marks, ...props }: Props) {
  const { t } = useI18n()
  const editor = useRef<MarkdownEditorHandle>(null)
  const providers = useDocProviders(workspaceId)
  const info = useQuery(queries.serverInfo())
  const limit = info.data?.limits.fileMaxBytes ?? null
  const files = useMemo<FileProvider>(() => docId
    ? pageFileProvider(workspaceId, docId, limit, (bytes) => t('composer.uploadTooLarge', { limit: formatSize(bytes) }), t('composer.uploadFailed'))
    : { canAttach: { reason: noFiles ?? t('docs.draft.filesAfterSave') }, upload: () => Promise.reject(new Error(noFiles ?? t('docs.draft.filesAfterSave'))) },
  [docId, workspaceId, limit, t, noFiles])
  return (
    <div className="doc-markdown-editor" data-doc-editor>
      <MarkdownEditor
        ref={editor}
        {...props}
        stickyNotice={marks ? <ConflictMarksBar text={props.value} labels={marks} editor={editor} /> : undefined}
        {...providers}
        context="doc"
        submit="mod-enter"
        label={label ?? t('docs.body')}
        rows={12}
        grow
        toolbar="full"
        files={files}
        renderPreview={(source, context) => <DocMarkdown workspaceId={workspaceId} source={source} context={context} />}
        // Preview opens at the place being written, drawn where the caret was (CC-13).
        onPreviewShown={(panel, caret) => keepPlace(panel, props.value, caret)}
      />
      <p className="hint doc-editor-hint keyboard-hint">{t('docs.edit.paragraphHint')}</p>
    </div>
  )
}
