import type { RefObject } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { Button } from '../../design/ui'
import { markedParts, type MergeLabels } from '../markdown-editor/mergeText'
import type { MarkdownEditorHandle } from '../markdown-editor/types'

/**
 * PFI-129: the parts of a re-applied Doc that still hold both sides, said under the editor's tabs and tools (it sticks with
 * them), with a way to walk from one to the next. The count follows the text, so it is as current as the markers in it.
 * It is not a live region: what is announced is said once by the page (the re-apply, the last part settled).
 */
export function ConflictMarksBar({ text, labels, editor }: { text: string; labels: MergeLabels; editor: RefObject<MarkdownEditorHandle | null> }) {
  const { t } = useI18n()
  const { lines, count } = markedParts(text, labels)
  if (count === 0) return null
  return (
    <div className="doc-marks" data-doc-marks>
      <p>{t('docs.conflict.marked', { count: String(count) })}</p>
      <div className="doc-marks-actions">
        <Button variant="secondary" onClick={() => editor.current?.goToLine(lines, 'first')}>{t('docs.conflict.first')}</Button>
        <Button variant="secondary" onClick={() => editor.current?.goToLine(lines, 'next')}>{t('docs.conflict.next')}</Button>
      </div>
    </div>
  )
}
