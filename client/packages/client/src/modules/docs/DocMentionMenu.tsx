import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SuggestionMenu } from '@blocknote/core/extensions'
import { useEditorDOMElement, useExtension, useExtensionState } from '@blocknote/react'
import { api } from '../../api'
import { useRichTextEnv } from '../../richtext/env'
import { MentionList, mentionOptionId, mentionRows, mergeMentionCandidates, MENTION_LIST_ID, type MentionRow, type ReferenceState } from '../../richtext/MentionList'
import type { MentionCandidate } from '../../richtext/editorExtensions'
import type { ObjectKind } from '../../richtext/reference'
import type { docSchema } from './schema'

type DocEditor = typeof docSchema.BlockNoteEditor

export function DocMentionMenu({ editor, workspaceId }: { editor: DocEditor; workspaceId: string }) {
  const menu = useExtension(SuggestionMenu)
  const state = useExtensionState(SuggestionMenu)
  const context = useRichTextEnv()
  useEffect(() => {
    menu.addSuggestionMenu({ triggerCharacter: '@' })
    return () => menu.removeSuggestionMenu('@')
  }, [menu])
  useEffect(() => {
    const active = menu.store.state
    if (active?.show && active.triggerCharacter === '@') menu.closeMenu()
  }, [menu, context?.resolver, context?.space])

  if (!state?.show || state.triggerCharacter !== '@') return null
  return (
    <DocMentionResults
      key={state.query}
      menu={menu}
      editor={editor}
      workspaceId={workspaceId}
      query={state.query}
      rect={state.referencePos}
    />
  )
}

function DocMentionResults({ editor, menu, workspaceId, query, rect }: {
  editor: DocEditor
  menu: ReturnType<typeof useExtension<typeof SuggestionMenu>>
  workspaceId: string
  query: string
  rect: DOMRect | null
}) {
  const editorElement = useEditorDOMElement()
  const term = query.trim()
  const [people, setPeople] = useState<MentionCandidate[]>([])
  const [refs, setRefs] = useState<ReferenceState>({ query: term, status: 'loading', found: null })
  const [request, setRequest] = useState<{ kind?: ObjectKind }>({})
  const [selected, setSelected] = useState(0)
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let current = true
    const kind = request.kind
    const timer = window.setTimeout(() => {
      if (kind) {
        void api.referenceCandidates(workspaceId, { q: term, kinds: kind.toLowerCase(), limit: 8 }).then(
          (found) => {
            if (!current) return
            setRefs((previous) => ({
              ...previous,
              status: 'ok',
              kind: undefined,
              found: mergeMentionCandidates(previous.found, found, kind),
              expanded: [...(previous.expanded ?? []), kind],
            }))
          },
          () => {
            if (current) setRefs((previous) => ({ ...previous, status: 'error', kind }))
          },
        )
        return
      }
      void Promise.allSettled([
        api.searchDirectory(workspaceId, { q: term, types: 'person', limit: 8 }),
        term ? api.referenceCandidates(workspaceId, { q: term, limit: 3 }) : Promise.resolve(null),
      ]).then(([directory, objects]) => {
        if (!current) return
        setPeople(directory.status === 'fulfilled' ? directory.value.results.flatMap(({ person }) => person
          ? [{ id: person.id, name: person.displayName, detail: person.organizationName, member: true }]
          : []) : [])
        setRefs({
          query: term,
          status: objects.status === 'rejected' ? 'error' : term ? 'ok' : 'idle',
          found: objects.status === 'fulfilled' ? objects.value : null,
          peopleError: directory.status === 'rejected',
        })
      })
    }, kind ? 0 : 150)
    return () => {
      window.clearTimeout(timer)
      current = false
    }
  }, [workspaceId, term, request])

  const rows = mentionRows(people, refs)
  const active = Math.min(selected, Math.max(0, rows.length - 1))
  const activeOption = rows.length ? mentionOptionId(active) : undefined
  useEffect(() => {
    if (!editorElement) return
    editorElement.setAttribute('aria-expanded', 'true')
    if (activeOption) {
      editorElement.setAttribute('aria-controls', MENTION_LIST_ID)
      editorElement.setAttribute('aria-activedescendant', activeOption)
    }
    return () => {
      editorElement.removeAttribute('aria-expanded')
      editorElement.removeAttribute('aria-controls')
      editorElement.removeAttribute('aria-activedescendant')
    }
  }, [editorElement, activeOption])
  const choose = (row: MentionRow) => {
    menu.closeMenu()
    menu.clearQuery()
    if (row.kind === 'person') editor.insertInlineContent([{ type: 'mention', props: { userId: row.person.id } }, ' '])
    else editor.insertInlineContent([{ type: 'reference', props: { kind: row.item.kind, id: row.item.id } }, ' '])
  }
  const search = (kind?: ObjectKind) => {
    editor.focus()
    setRefs((previous) => kind
      ? { ...previous, status: 'loading', kind }
      : { query: term, status: 'loading', found: null })
    if (!kind) setSelected(0)
    setRequest({ kind })
  }

  useEffect(() => {
    if (!editorElement) return
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      switch (event.key) {
        case 'Escape':
          menu.closeMenu()
          break
        case 'Enter': {
          const row = rows[active]
          if (row) choose(row)
          break
        }
        case 'ArrowUp':
        case 'ArrowDown':
          if (rows.length) setSelected((active + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
          break
        case 'Tab': {
          const action = root.current?.querySelector<HTMLElement>('button:not(:disabled)')
          if (event.shiftKey || !action) {
            menu.closeMenu()
            event.stopPropagation()
            return
          }
          action.focus()
          break
        }
        default:
          return
      }
      event.preventDefault()
      event.stopPropagation()
    }
    // BlockNote normally closes on blur. Moving between the editor and its own Retry button keeps the query.
    const onFocusChange = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && root.current?.contains(event.relatedTarget)) event.stopImmediatePropagation()
    }
    editorElement.addEventListener('keydown', onKey, true)
    editorElement.addEventListener('blur', onFocusChange, true)
    editorElement.addEventListener('focus', onFocusChange, true)
    return () => {
      editorElement.removeEventListener('keydown', onKey, true)
      editorElement.removeEventListener('blur', onFocusChange, true)
      editorElement.removeEventListener('focus', onFocusChange, true)
    }
  })

  return createPortal(
    <div className="doc-mention-popover" ref={root} onBlur={(event) => {
      if (event.relatedTarget instanceof Node && editorElement?.contains(event.relatedTarget)) return
      if (!event.currentTarget.contains(event.relatedTarget)) menu.closeMenu()
    }} onKeyDown={(event) => {
      if (event.key === 'Escape' || (event.key === 'Tab' && event.shiftKey)) {
        event.preventDefault()
        editor.focus()
        menu.closeMenu()
      }
    }}>
      <MentionList ui={{ people, refs, rows, selected: active, rect, choose, retry: () => search(refs.kind), more: search }} />
    </div>,
    document.body,
  )
}
