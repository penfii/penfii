import '@blocknote/mantine/style.css'
import { MantineProvider } from '@mantine/core'
import { en as enDictionary, ko as koDictionary } from '@blocknote/core/locales'
import { selectedFragmentToHTML, type BlockNoteEditor } from '@blocknote/core'
import { FormattingToolbar, FormattingToolbarController } from '@blocknote/react'
import { BlockNoteView } from '@blocknote/mantine'
import type { ClipboardEvent, ReactNode } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { FormatButtons, PhoneFormatBar } from './FormatBar'
import { useDocContext } from './docContext'
import { DOC_REFERENCE_SELECTOR, docReferenceClipboard } from './referenceClipboard'

/** Shared Docs BlockNote surface: schema/editor creation remains with the caller; rendering and toolbar stay consistent. */
export function BlockNoteSurface({ editor, editable, children }: { editor: BlockNoteEditor<any, any, any>; editable: boolean; children?: ReactNode }) {
  const context = useDocContext()
  const { t } = useI18n()
  function copyReferences(event: ClipboardEvent<HTMLDivElement>, cut = false) {
    const view = editor.prosemirrorView
    const selection = view?.state.selection
    let hasReference = false
    selection?.content().content.descendants((node) => {
      if (node.type.name === 'reference') hasReference = true
    })
    let html
    if (hasReference && selection && !selection.empty) {
      html = selectedFragmentToHTML(view, editor)
    } else {
      // A read-only editor or the browser's own selection can have a DOM range
      // before ProseMirror reflects it in its selection.
      const nativeSelection = window.getSelection()
      if (!nativeSelection || nativeSelection.isCollapsed || !nativeSelection.rangeCount) return
      const range = nativeSelection.getRangeAt(0)
      if (!editor.domElement?.contains(range.commonAncestorContainer)) return
      const selected = document.createElement('div')
      selected.append(range.cloneContents())
      if (!selected.querySelector(DOC_REFERENCE_SELECTOR)) return
      html = { clipboardHTML: selected.innerHTML, externalHTML: selected.innerHTML }
    }
    const copy = docReferenceClipboard(html.clipboardHTML, html.externalHTML, context, {
      checking: t('reference.checking'),
      unavailable: t('reference.unavailable'),
    })
    event.preventDefault()
    event.stopPropagation()
    event.clipboardData.clearData()
    event.clipboardData.setData('blocknote/html', copy.internal)
    event.clipboardData.setData('text/html', copy.external)
    event.clipboardData.setData('text/plain', copy.plain)
    if (cut && editable && hasReference) editor.transact((transaction) => transaction.deleteSelection())
  }
  return (
    <MantineProvider withGlobalClasses={false} withCssVariables={false}>
      <BlockNoteView editor={editor} theme="light" slashMenu={false} formattingToolbar={false} editable={editable}
        onCopyCapture={copyReferences}
        onCutCapture={(event) => copyReferences(event, true)}
      >
        <FormattingToolbarController formattingToolbar={() => <FormattingToolbar><FormatButtons /></FormattingToolbar>} />
        {editable ? <PhoneFormatBar /> : null}
        {children}
      </BlockNoteView>
    </MantineProvider>
  )
}

export function blockNoteDictionary(locale: string) {
  return locale === 'ko-KR' ? koDictionary : enDictionary
}
