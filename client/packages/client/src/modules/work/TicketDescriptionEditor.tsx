import { useEffect, useMemo, useRef, useState } from 'react'
import { SuggestionMenuController, useCreateBlockNote } from '@blocknote/react'
import type { DocContent } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import { BlockNoteSurface, blockNoteDictionary } from '../docs/BlockNoteSurface'
import { toBlocks, toContent } from '../docs/draftModel'
import { docSchema, type DocReferenceKind } from '../docs/schema'
import { DocContext, useDocReferenceResolver, useOpenReference, type DocEditorContext } from '../docs/docContext'
import { ReferencePicker } from '../docs/ReferencePicker'
import { DocMentionMenu } from '../docs/DocMentionMenu'
import { slashMenuItems } from '../docs/suggestionItems'

function useTicketDocContext(workspaceId: string): DocEditorContext {
  const resolver = useDocReferenceResolver(workspaceId)
  const open = useOpenReference(workspaceId)
  return useMemo(() => ({ workspaceId, resolver, open }), [workspaceId, resolver, open])
}

function useDocModelEditor(content: DocContent, label?: string) {
  const { locale } = useI18n()
  return useCreateBlockNote({
    schema: docSchema,
    dictionary: blockNoteDictionary(locale),
    initialContent: toBlocks(content) as any,
    // A field among others (the Create form) names its text area, as a labelled textarea would be named.
    domAttributes: label ? { editor: { 'aria-label': label } } : undefined,
  }, [locale, label])
}

/**
 * A Ticket description on the Docs editor model, without files (a Ticket holds files as attachments). It starts
 * from `content` once; to start over, mount it again with a new `key`. It is used where a description is edited
 * (a Ticket's panel) and where a Ticket is created, so both offer the same blocks and the same `/` menu.
 */
export function TicketDescriptionEditor({ content, workspaceId, projectId, onChange, editable, onCancel, onSave, autoFocus = true, label }: {
  content: DocContent
  workspaceId: string
  projectId: string
  onChange: (content: DocContent) => void
  editable: boolean
  onCancel: () => void
  onSave: () => void
  /** Takes the focus when it opens (an Edit click); the Create form leaves it with the title. */
  autoFocus?: boolean
  /** The accessible name of the text area, when no heading names it. */
  label?: string
}) {
  const { t } = useI18n()
  const context = useTicketDocContext(workspaceId)
  const [picker, setPicker] = useState<{ kind: DocReferenceKind; insert: (id: string) => void } | null>(null)
  const editor = useDocModelEditor(content, label)
  const changeRef = useRef(onChange)
  changeRef.current = onChange
  const focusOnOpen = useRef(autoFocus)
  useEffect(() => {
    if (focusOnOpen.current) editor.focus()
    return editor.onChange(() => changeRef.current(toContent(editor.document)))
  }, [editor])
  return (
    <DocContext.Provider value={context}>
      <div className="ticket-description-blocknote" onKeyDownCapture={(event) => {
        // Ctrl+Enter saves (or creates) before the editor sees it: ProseMirror marks every Enter it has no command for
        // as handled, so in the bubbling handler below it would always look taken. No menu of the editor uses it.
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
          event.preventDefault()
          event.stopPropagation()
          onSave()
        }
      }} onKeyDown={(event) => {
        // A key an open menu or toolbar of the editor has already taken (Escape closing the `/` or `@` menu) is not
        // the editor's own: it must not end the edit and drop what was typed.
        if (event.defaultPrevented) return
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel() }
      }}>
        <BlockNoteSurface editor={editor} editable={editable}>
          {editable ? <SuggestionMenuController triggerCharacter="/" getItems={async (query) => slashMenuItems(editor, query, { files: false, t, pickReference: (kind, insert) => setPicker({ kind, insert }) })} /> : null}
          {editable ? <DocMentionMenu editor={editor} workspaceId={workspaceId} /> : null}
        </BlockNoteSurface>
      </div>
      {/* Outside the key handler above: Escape in the picker closes the picker, not the edit. */}
      {picker ? <ReferencePicker kind={picker.kind} workspaceId={workspaceId} projectId={projectId} onPick={(id) => { picker.insert(id); setPicker(null) }} onClose={() => { setPicker(null); editor.focus() }} /> : null}
    </DocContext.Provider>
  )
}

/** The saved description, rendered by the same editor read-only so it looks as it did while it was written. */
export function TicketDescriptionRead({ content, workspaceId }: { content: DocContent; workspaceId: string }) {
  const context = useTicketDocContext(workspaceId)
  const editor = useDocModelEditor(content)
  return <DocContext.Provider value={context}><div className="ticket-description-blocknote"><BlockNoteSurface editor={editor} editable={false} /></div></DocContext.Provider>
}
