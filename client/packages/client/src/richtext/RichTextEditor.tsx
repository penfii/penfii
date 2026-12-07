import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { RichTextDoc } from '@penfii/contracts'
import { EditorContent, useEditor } from '@tiptap/react'
import { Selection } from '@tiptap/pm/state'
import { useI18n } from '../i18n/I18nProvider'
import { editorToRichText, richTextToEditor, sameRichText } from './adapter'
import { exitSuggestion } from '@tiptap/suggestion'
import type { Range } from '@tiptap/core'
import { editorExtensions, mentionSuggestionKey, paintReference, type MentionCandidate } from './editorExtensions'
import { MENTION_LIST_ID, MentionList, mentionOptionId, mentionRows, mergeMentionCandidates, type MentionRow, type MentionUi, type ReferenceState } from './MentionList'
import { referenceShown, type ObjectKind } from './reference'
import { useMentionNameOf, useRichTextEnv, useResolverVersion } from './env'
import { containsFence, fenceOpening } from './fence'
import { pastedLink } from './linkPaste'
import { parseRichText } from './parse'
import { toggleCodeBlock, toggleInlineCode } from './codeCommands'
import { TOOLBAR_SHORTCUTS, ariaShortcut, commandTitle } from './shortcuts'
import { isSafeHttpUrl } from './url'
import { isImeKey } from '../ui/ime'

function openFence(editor: NonNullable<ReturnType<typeof useEditor>>): boolean {
  return editor.chain().focus().command(({ tr, state }) => {
    const { $from } = state.selection
    if ($from.parent.type.name !== 'paragraph') return false
    const opening = fenceOpening($from.parent.textContent)
    if (!opening) return false
    const node = state.schema.nodes.codeBlock?.create({ language: opening.language })
    if (!node) return false
    tr.replaceWith($from.before(), $from.after(), node)
    return true
  }).run()
}

function markdownLike(text: string): boolean {
  return /(\*\*|~~|(^|[^*])\*[^*\n]+\*|`|^#{1,6} |^> |^[-*] |^\d+\. |\[[^\]]+\]\(https?:\/\/)/m.test(text)
}

export type RichTextEditorHandle = {
  insertText: (text: string) => void
  /** Puts the caret in the editor. Used when a writing surface becomes the active one. False when the view is not ready. */
  focus: (options?: { immediate?: boolean }) => boolean
}

export const RichTextEditor = forwardRef<RichTextEditorHandle, {
  value: RichTextDoc
  onChange: (value: RichTextDoc) => void
  onSend?: () => void
  label: string
  placeholder?: string
  baseline?: RichTextDoc | null
  onFiles?: (files: File[]) => void
  /** Puts the cursor at the end of the text when the editor appears. */
  autoFocus?: boolean
  /**
   * `@` opens a list of people from `search` (from the first `@`). Tickets and Docs the writer can read are offered in the same
   * list wherever the app provides them (`searchReferences` of the rich text environment), with or without people.
   */
  mentions?: { search: (query: string) => Promise<MentionCandidate[]> }
  /**
   * What sends (`onSend`): `enter` (a message: Enter sends, Shift+Enter breaks the line) or `mod-enter` (a comment: Enter
   * breaks the line, Ctrl or ⌘ with Enter sends).
   */
  sendWith?: 'enter' | 'mod-enter'
}>(function RichTextEditor({
  value,
  onChange,
  onSend,
  label,
  placeholder,
  baseline,
  onFiles,
  autoFocus = false,
  mentions,
  sendWith = 'enter',
}, ref) {
  const { t } = useI18n()
  const tRef = useRef(t)
  tRef.current = t
  const onChangeRef = useRef(onChange)
  const onSendRef = useRef(onSend)
  const baselineRef = useRef(baseline ?? null)
  const placeholderRef = useRef(placeholder ?? '')
  const onFilesRef = useRef(onFiles)
  const sendWithRef = useRef(sendWith)
  sendWithRef.current = sendWith
  const editorRef = useRef<ReturnType<typeof useEditor>>(null)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkHref, setLinkHref] = useState('')
  const [revision, setRevision] = useState(0)
  const searchRef = useRef(mentions?.search)
  const mentionUiRef = useRef<MentionUi | null>(null)
  const mentionMenuRef = useRef<HTMLDivElement>(null)
  const requeryRef = useRef<(() => void) | null>(null)
  const [mentionUi, setMentionUiState] = useState<MentionUi | null>(null)
  const nameOf = useMentionNameOf()
  const nameOfRef = useRef(nameOf)
  nameOfRef.current = nameOf
  const env = useRichTextEnv()
  useResolverVersion(env)
  searchRef.current = mentions?.search
  function setMentionUi(next: MentionUi | null) {
    mentionUiRef.current = next
    setMentionUiState(next)
  }
  const envRef = useRef(env)
  envRef.current = env
  // `@` is offered where people or Tickets and Docs can be searched; the choice is made when the editor is made.
  const mentionsEnabled = useRef(Boolean(mentions) || Boolean(env?.searchReferences)).current
  onChangeRef.current = onChange
  onSendRef.current = onSend
  baselineRef.current = baseline ?? null
  placeholderRef.current = placeholder ?? ''
  onFilesRef.current = onFiles

  const editor = useEditor({
    immediatelyRender: true,
    autofocus: autoFocus ? 'end' : false,
    extensions: editorExtensions(() => placeholderRef.current, {
      nameOf: (userId) => nameOfRef.current(userId),
      suggestion: mentionsEnabled
        ? {
            char: '@',
            pluginKey: mentionSuggestionKey,
            allowSpaces: false,
            // `@` after a letter is part of a word (an address), not a mention.
            allowedPrefixes: [' ', '\n', '(', '"'],
            items: async ({ query }) => {
              try {
                // An answer of a scope that was replaced meanwhile (another conversation, the scope that was still unknown)
                // is never shown: the word is asked again with the current search (`requeryRef` does the same for a list
                // whose word did not change).
                for (;;) {
                  const search = searchRef.current
                  if (!search) return []
                  const found = await search(query)
                  if (search === searchRef.current) return found
                }
              } catch {
                return []
              }
            },
            command: ({ editor: current, range, props }) => {
              current
                .chain()
                .focus()
                .insertContentAt(range, [
                  { type: 'mention', attrs: { occurrenceId: crypto.randomUUID(), kind: 'USER', userId: props.id, label: props.name } },
                  { type: 'text', text: ' ' },
                ])
                .run()
            },
            render: () => {
              let selected = 0
              let people: MentionCandidate[] = []
              let range: Range | null = null
              let rect: DOMRect | null = null
              let pick: ((item: MentionCandidate) => void) | null = null
              let last: Parameters<typeof take>[0] | null = null
              let asked = 0
              let refs: ReferenceState | null = null
              // Each search of Tickets and Docs has its own number; an answer to an earlier one (the query changed, the list
              // closed, Try again was pressed) is dropped, so an older list never replaces the current one.
              let generation = 0
              let pending: AbortController | null = null
              let timer: ReturnType<typeof setTimeout> | undefined
              const objects = () => envRef.current?.searchReferences
              const draw = () => {
                const rows = mentionRows(people, refs)
                selected = rows.length === 0 ? 0 : Math.min(selected, rows.length - 1)
                setMentionUi({ people, refs, rows, selected, rect, choose, retry, more })
              }
              const stopSearch = () => {
                generation += 1
                pending?.abort()
                pending = null
                if (timer !== undefined) clearTimeout(timer)
                timer = undefined
              }
              const searchObjects = (query: string, delay: number, kind?: ObjectKind) => {
                stopSearch()
                const search = objects()
                if (!search) {
                  refs = null
                  return
                }
                if (query.length === 0) {
                  refs = { query, status: 'idle', found: null }
                  return
                }
                const previous = kind && refs?.query === query ? refs : null
                const kept = previous?.found ?? null
                refs = { query, status: 'loading', found: kept, kind, expanded: previous?.expanded }
                const mine = generation
                timer = setTimeout(() => {
                  timer = undefined
                  const controller = new AbortController()
                  pending = controller
                  const request = kind ? search(query, controller.signal, kind) : search(query, controller.signal)
                  request.then(
                    (found) => {
                      if (mine !== generation) return
                      refs = {
                        query,
                        status: 'ok',
                        found: mergeMentionCandidates(kept, found, kind),
                        expanded: kind ? [...(previous?.expanded ?? []), kind] : undefined,
                      }
                      draw()
                    },
                    () => {
                      if (mine !== generation) return
                      refs = { query, status: 'error', found: kept, kind, expanded: previous?.expanded }
                      draw()
                    },
                  )
                }, delay)
              }
              function retry() {
                if (!refs) return
                searchObjects(refs.query, 0, refs.kind)
                draw()
                editorRef.current?.commands.focus()
              }
              function more(kind: ObjectKind) {
                if (!refs) return
                searchObjects(refs.query, 0, kind)
                draw()
                editorRef.current?.commands.focus()
              }
              function choose(row: MentionRow) {
                if (row.kind === 'person') {
                  pick?.(row.person)
                  return
                }
                const current = editorRef.current
                if (!current || !range) return
                current
                  .chain()
                  .focus()
                  .insertContentAt(range, [
                    { type: 'reference', attrs: { kind: row.item.kind, id: row.item.id } },
                    { type: 'text', text: ' ' },
                  ])
                  .run()
              }
              const take = (props: { items: MentionCandidate[]; query: string; range: Range; clientRect?: (() => DOMRect | null) | null; command: (item: MentionCandidate) => void }) => {
                last = props
                people = props.items
                range = props.range
                rect = props.clientRect?.() ?? null
                pick = props.command
                if (objects() && refs?.query !== props.query) searchObjects(props.query, 150)
                if (!objects()) refs = null
                draw()
              }
              // The people search was replaced while the list is open (the scope of the conversation arrived, or it changed):
              // what the old one found is dropped at once and the word being typed is searched again, so typing is not lost.
              requeryRef.current = () => {
                if (!last) return
                const props = last
                asked += 1
                const mine = asked
                people = []
                draw()
                const search = searchRef.current
                if (!search) return
                search(props.query).then(
                  (found) => {
                    if (mine !== asked || last !== props || search !== searchRef.current) return
                    take({ ...props, items: found })
                  },
                  () => undefined,
                )
              }
              return {
                onStart: (props) => {
                  selected = 0
                  refs = null
                  asked += 1
                  take(props)
                },
                onUpdate: (props) => {
                  asked += 1
                  take(props)
                },
                onExit: () => {
                  asked += 1
                  // `requeryRef` stays: this renderer serves every later suggestion of the editor, and `last` says whether one is open.
                  last = null
                  stopSearch()
                  refs = null
                  setMentionUi(null)
                },
                onKeyDown: ({ event, view }) => {
                  const ui = mentionUiRef.current
                  if (!ui) return false
                  // While a word is being composed (Korean and other input methods), the keys are the input method's.
                  if (event.isComposing || event.keyCode === 229) return false
                  if (event.key === 'Escape') {
                    exitSuggestion(view, mentionSuggestionKey)
                    setMentionUi(null)
                    return true
                  }
                  const rows = ui.rows
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    if (rows.length === 0) return true
                    const step = event.key === 'ArrowDown' ? 1 : -1
                    selected = (selected + step + rows.length) % rows.length
                    setMentionUi({ ...ui, selected })
                    return true
                  }
                  if (event.key === 'Enter') {
                    const picked = rows[selected]
                    if (picked) ui.choose(picked)
                    return true
                  }
                  if (event.key === 'Tab') {
                    const action = mentionMenuRef.current?.querySelector<HTMLElement>('button:not(:disabled)')
                    if (!event.shiftKey && action) {
                      event.preventDefault()
                      action.focus()
                      return true
                    }
                    // No action in the list: Tab closes it and moves on as it would anyway.
                    exitSuggestion(view, mentionSuggestionKey)
                    setMentionUi(null)
                    return false
                  }
                  return false
                },
              }
            },
          }
        : null,
    }, {
      shownAs: (kind, id) => referenceShown(envRef.current, kind, id),
      neutral: () => ({ loading: tRef.current('reference.checking'), unavailable: tRef.current('reference.unavailable'), archived: tRef.current('mention.archived') }),
    }),
    content: richTextToEditor(value),
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': label,
      },
      handleKeyDown: (_view, event) => {
        // With the people list open, Enter and Tab choose from it (the list handles them), they do not send.
        // With nothing to choose (still looking, nothing found, a failure) Enter does not send either: the list takes it.
        const picking = mentionUiRef.current
        if (picking && (event.key === 'Enter' || event.key === 'Tab') && !event.isComposing && event.keyCode !== 229) return false
        if (event.key !== 'Enter' || event.shiftKey) return false
        if (event.isComposing || event.keyCode === 229) return true
        const current = editorRef.current
        if (!current) return false
        // A comment (`mod-enter`) sends with Ctrl or ⌘ and Enter from anywhere in the text, a list and a code block included;
        // its plain Enter is a new line, list item or code line, as a message's Enter is inside a list or a code block.
        const commentStyle = sendWithRef.current === 'mod-enter'
        if (commentStyle && (event.ctrlKey || event.metaKey) && onSendRef.current) {
          event.preventDefault()
          onSendRef.current()
          return true
        }
        if (current.isActive('listItem') || current.isActive('codeBlock')) return false
        if (openFence(current)) {
          event.preventDefault()
          return true
        }
        if (commentStyle || !onSendRef.current) return false
        event.preventDefault()
        onSendRef.current()
        return true
      },
      handlePaste: (_view, event) => {
        const current = editorRef.current
        if (!current) return false
        const files = [...(event.clipboardData?.files ?? [])]
        if (files.length > 0 && onFilesRef.current) {
          event.preventDefault()
          onFilesRef.current(files)
          return true
        }
        const text = event.clipboardData?.getData('text/plain') ?? ''
        const html = event.clipboardData?.getData('text/html') ?? ''
        if (!current.state.selection.empty) {
          const href = pastedLink(text)
          if (href) {
            event.preventDefault()
            current.chain().focus().extendMarkRange('link').setLink({ href }).run()
            return true
          }
          const attempt = text.trim()
          if (attempt.length > 0 && !/\s/.test(attempt) && /^[a-z][a-z0-9+.-]*:/i.test(attempt)) {
            event.preventDefault()
            return true
          }
        }
        if (text.length === 0) return false
        if (html.trim().length > 0 && !containsFence(text)) return false
        if (!text.includes('\n') && !markdownLike(text) && !containsFence(text)) return false
        const imported = richTextToEditor(parseRichText(text))
        current.commands.insertContent(imported.content ?? [])
        return true
      },
      handleDrop: (_view, event) => {
        const files = [...(event.dataTransfer?.files ?? [])]
        if (files.length === 0 || !onFilesRef.current) return false
        event.preventDefault()
        onFilesRef.current(files)
        return true
      },
      handleDOMEvents: {
        // ProseMirror takes Escape for itself and prevents its default, which hides it from whatever surrounds the editor: a
        // panel that closes on Escape, a comment being changed that is left with it. Nothing in the editor uses Escape except the
        // list of people, so with that list shut the key is left alone and goes on to the page.
        keydown: (_view, event) => event.key === 'Escape' && !mentionUiRef.current,
        dragover: (_view, event) => {
          if (![...(event.dataTransfer?.types ?? [])].includes('Files')) return false
          event.preventDefault()
          return true
        },
      },
    },
    onUpdate: ({ editor: current }) => {
      onChangeRef.current(editorToRichText(current.getJSON(), baselineRef.current))
    },
    onTransaction: () => setRevision((current) => current + 1),
  })
  editorRef.current = editor
  useImperativeHandle(ref, () => ({
    insertText(text: string) {
      editor?.chain().focus().insertContent(text).run()
    },
    focus(options) {
      // `commands` reads the view, and that throws until EditorContent has mounted it.
      if (!editor || editor.isDestroyed || !editor.view) return false
      if (options?.immediate) {
        const { state, view } = editor
        const end = Selection.atEnd(state.doc)
        if (!state.selection.eq(end)) view.dispatch(state.tr.setSelection(end))
        view.focus()
      } else {
        editor.commands.focus('end')
      }
      return true
    },
  }), [editor])

  const listOpen = Boolean(mentionUi && mentionUi.rows.length > 0)
  const activeOption = mentionUi && listOpen ? mentionOptionId(mentionUi.selected) : undefined
  // The list belongs to one workspace and person (the resolver is made per workspace visit and person): another one closes
  // it. The `space` of the same workspace arriving or being fetched again does not, it would end what is being typed.
  const resolver = env?.resolver
  const resolverShown = useRef(resolver)
  useEffect(() => {
    if (resolverShown.current === resolver) return
    resolverShown.current = resolver
    if (editor && !editor.isDestroyed) exitSuggestion(editor.view, mentionSuggestionKey)
  }, [editor, resolver])
  const searchShown = useRef(mentions?.search)
  useEffect(() => {
    if (searchShown.current === mentions?.search) return
    searchShown.current = mentions?.search
    requeryRef.current?.()
  }, [mentions?.search])
  useEffect(() => {
    if (!editor) return
    editor.setOptions({
      editorProps: {
        ...editor.options.editorProps,
        attributes: {
          ...editor.options.editorProps.attributes,
          'aria-label': label,
          ...(mentionsEnabled ? { 'aria-haspopup': 'listbox', 'aria-expanded': String(listOpen) } : {}),
          ...(listOpen ? { 'aria-controls': MENTION_LIST_ID } : {}),
          ...(activeOption ? { 'aria-activedescendant': activeOption } : {}),
        },
      },
    })
  }, [editor, label, listOpen, activeOption, mentionsEnabled])

  const resolverVersion = env?.resolver.getVersion()
  // Names that arrive after the text was drawn replace the placeholder in the mentions on screen.
  useEffect(() => {
    if (!editor || editor.isDestroyed || !editor.view) return
    editor.view.dom.querySelectorAll<HTMLElement>('[data-mention-user]').forEach((node) => {
      const name = nameOfRef.current(node.dataset.mentionUser ?? '')
      if (name) node.textContent = `@${name}`
    })
    // Titles of Tickets and Docs too, and the neutral chip of one the reader can no longer open.
    const neutral = { loading: t('reference.checking'), unavailable: t('reference.unavailable'), archived: t('mention.archived') }
    editor.view.dom.querySelectorAll<HTMLElement>('[data-editor-reference-id]').forEach((node) => {
      const kind = node.dataset.editorReferenceKind === 'DOC' ? 'DOC' : 'TICKET'
      paintReference(node, referenceShown(env, kind, node.dataset.editorReferenceId ?? ''), kind, neutral)
    })
  }, [editor, resolverVersion, env, t])

  useEffect(() => {
    if (!editor) return
    const current = editorToRichText(editor.getJSON(), baseline ?? null)
    if (sameRichText(current, value)) return
    editor.commands.setContent(richTextToEditor(value), { emitUpdate: false })
  }, [baseline, editor, value])

  function openLink() {
    if (!editor) return
    const current = editor.getAttributes('link').href
    setLinkHref(typeof current === 'string' ? current : '')
    setLinkOpen(true)
    editor.chain().focus().run()
  }

  if (editor) {
    const storage = editor.storage as { linkShortcut?: { open: () => void } }
    if (storage.linkShortcut) storage.linkShortcut.open = openLink
  }

  function applyLink() {
    if (!editor) return
    const href = linkHref.trim()
    if (!isSafeHttpUrl(href)) return
    const chain = editor.chain().focus()
    if (editor.state.selection.empty) {
      chain.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run()
    } else {
      chain.extendMarkRange('link').setLink({ href }).run()
    }
    setLinkOpen(false)
  }

  const pressed = (name: string) => Boolean(editor?.isActive(name))
  return (
    <div className="rich-editor" data-revision={revision}>
      <div
        className="rich-toolbar"
        role="toolbar"
        aria-label={label}
        onMouseDown={(event) => {
          if (event.target instanceof Element && event.target.closest('button')) event.preventDefault()
        }}
      >
        <span className="toolbar-group">
        <button type="button" aria-label={t('composer.bold')} aria-pressed={pressed('bold')} aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.bold)} title={commandTitle(t('composer.bold'), TOOLBAR_SHORTCUTS.bold)} onClick={() => editor?.chain().focus().toggleBold().run()}><span aria-hidden="true" className="g-bold">B</span></button>
        <button type="button" aria-label={t('composer.italic')} aria-pressed={pressed('italic')} aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.italic)} title={commandTitle(t('composer.italic'), TOOLBAR_SHORTCUTS.italic)} onClick={() => editor?.chain().focus().toggleItalic().run()}><span aria-hidden="true" className="g-italic">I</span></button>
        <button type="button" aria-label={t('composer.strike')} aria-pressed={pressed('strike')} aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.strike)} title={commandTitle(t('composer.strike'), TOOLBAR_SHORTCUTS.strike)} onClick={() => editor?.chain().focus().toggleStrike().run()}><span aria-hidden="true" className="g-strike">S</span></button>
        </span>
        <span className="toolbar-sep" aria-hidden="true" />
        <span className="toolbar-group">
        <button type="button" aria-label={t('composer.quote')} aria-pressed={pressed('blockquote')} aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.blockquote)} title={commandTitle(t('composer.quote'), TOOLBAR_SHORTCUTS.blockquote)} onClick={() => editor?.chain().focus().toggleBlockquote().run()}><span aria-hidden="true" className="">❝</span></button>
        <button type="button" aria-label={t('composer.bullet')} aria-pressed={pressed('bulletList')} aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.bulletList)} title={commandTitle(t('composer.bullet'), TOOLBAR_SHORTCUTS.bulletList)} onClick={() => editor?.chain().focus().toggleBulletList().run()}><span aria-hidden="true" className="">•≡</span></button>
        <button type="button" aria-label={t('composer.ordered')} aria-pressed={pressed('orderedList')} aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.orderedList)} title={commandTitle(t('composer.ordered'), TOOLBAR_SHORTCUTS.orderedList)} onClick={() => editor?.chain().focus().toggleOrderedList().run()}><span aria-hidden="true" className="">1.</span></button>
        </span>
        <span className="toolbar-sep" aria-hidden="true" />
        <span className="toolbar-group">
        <button type="button" aria-label={t('composer.code')} aria-pressed={pressed('code')} aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.code)} title={commandTitle(t('composer.code'), TOOLBAR_SHORTCUTS.code)} onClick={() => { if (editor) toggleInlineCode(editor) }}><span aria-hidden="true" className="">&lt;/&gt;</span></button>
        <button type="button" aria-label={t('composer.codeBlock')} aria-pressed={pressed('codeBlock')} aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.codeBlock)} title={commandTitle(t('composer.codeBlock'), TOOLBAR_SHORTCUTS.codeBlock)} onClick={() => { if (editor) toggleCodeBlock(editor) }}><span aria-hidden="true">{'{ }'}</span></button>
        </span>
        <span className="toolbar-sep" aria-hidden="true" />
        <button
          type="button"
          aria-label={t('composer.link')}
          aria-pressed={pressed('link') || linkOpen}
          aria-keyshortcuts={ariaShortcut(TOOLBAR_SHORTCUTS.link)}
          title={commandTitle(t('composer.link'), TOOLBAR_SHORTCUTS.link)}
          onClick={() => {
            if (!editor) return
            if (editor.isActive('link') && !linkOpen) {
              editor.chain().focus().unsetLink().run()
              setLinkOpen(false)
              return
            }
            openLink()
          }}
        >
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></svg>
        </button>
        {linkOpen ? (
          <input
            className="rich-link"
            aria-label={t('composer.linkUrl')}
            value={linkHref}
            onChange={(event) => setLinkHref(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !isImeKey(event)) {
                event.preventDefault()
                applyLink()
              }
            }}
          />
        ) : null}
      </div>
      <EditorContent editor={editor} />
      {mentionUi ? <MentionList ui={mentionUi} rootRef={mentionMenuRef} /> : null}
    </div>
  )
})
