import { Extension, Node, mergeAttributes } from '@tiptap/core'
import Placeholder from '@tiptap/extension-placeholder'
import StarterKit from '@tiptap/starter-kit'
import { PluginKey } from '@tiptap/pm/state'
import Suggestion, { type SuggestionOptions } from '@tiptap/suggestion'
import { isSafeHttpUrl } from './url'
import { REFERENCE_MARK, type ObjectKind, type ReferenceShown } from './reference'

/** The people a mention can name: what the list shows and the id that is stored. */
export type MentionCandidate = { id: string; name: string; detail?: string; member: boolean }

export const mentionSuggestionKey = new PluginKey('mentionSuggestion')

type MentionOptions = {
  /** Where `@` opens a list. Absent: the node only keeps mentions already in the text (documents, tickets). */
  suggestion: Omit<SuggestionOptions<MentionCandidate, MentionCandidate>, 'editor'> | null
  /** The name to show for a person, when it is known. */
  nameOf: (userId: string) => string | undefined
}

/** A mention of a person. It stores the id (and an occurrence id); the name is only shown. */
export const Mention = Node.create<MentionOptions>({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: false,
  addOptions() {
    return { suggestion: null, nameOf: () => undefined }
  },
  addAttributes() {
    return {
      occurrenceId: { default: '' },
      kind: { default: 'USER' },
      userId: { default: '' },
      // The name shown while editing; it is not part of the saved text.
      label: { default: '', rendered: false },
    }
  },
  parseHTML: () => [{ tag: 'span[data-mention-id]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'span',
    mergeAttributes({ class: 'mention' }, HTMLAttributes),
    `@${String(HTMLAttributes.label || '…')}`,
  ],
  addNodeView() {
    const nameOf = this.options.nameOf
    return ({ node }) => {
      const dom = document.createElement('span')
      dom.className = 'mention'
      dom.contentEditable = 'false'
      const paint = (userId: string, label: string) => {
        dom.dataset.mentionUser = userId
        dom.textContent = `@${nameOf(userId) ?? (label || '…')}`
      }
      paint(String(node.attrs.userId), String(node.attrs.label ?? ''))
      return {
        dom,
        update: (next) => {
          if (next.type !== node.type) return false
          paint(String(next.attrs.userId), String(next.attrs.label ?? ''))
          return true
        },
      }
    }
  },
  addProseMirrorPlugins() {
    const suggestion = this.options.suggestion
    return suggestion ? [Suggestion({ editor: this.editor, ...suggestion })] : []
  },
})

type ReferenceOptions = {
  /** What the reader may see of a reference now (a title and address, a pause, or nothing about it). */
  shownAs: (kind: ObjectKind, id: string) => ReferenceShown
  /** The neutral words for a reference that is being checked or cannot be opened. */
  neutral: () => { loading: string; unavailable: string; archived: string }
}

function kindOf(value: unknown): ObjectKind {
  return value === 'DOC' ? 'DOC' : 'TICKET'
}

/** Paints a reference chip in the editor; kept on the element so a later answer can repaint it. */
export function paintReference(dom: HTMLElement, shown: ReferenceShown, kind: ObjectKind, labels: ReturnType<ReferenceOptions['neutral']>) {
  dom.classList.toggle('is-unavailable', shown.state === 'unavailable')
  dom.classList.toggle('is-loading', shown.state === 'loading')
  dom.textContent = shown.state === 'ok'
    ? `${REFERENCE_MARK[kind]} ${shown.title}${shown.archived ? ` · ${labels.archived}` : ''}`
    : shown.state === 'loading' ? labels.loading : labels.unavailable
  if (shown.state === 'ok') dom.title = shown.title
  else dom.removeAttribute('title')
}

/**
 * A Ticket or Doc picked from `@`. It stores the kind and the id only; the title is drawn for the reader and never saved.
 * Copied out of the editor, one the reader can open keeps its kind and id (a paste here checks access again) and its plain
 * text is its address; one they cannot open, or one still being checked, copies as neutral words with no id.
 */
export const Reference = Node.create<ReferenceOptions>({
  name: 'reference',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: false,
  addOptions() {
    return { shownAs: () => ({ state: 'unavailable' }), neutral: () => ({ loading: '…', unavailable: '…', archived: '' }) }
  },
  addAttributes() {
    return {
      kind: { default: 'TICKET', parseHTML: (element) => kindOf(element.getAttribute('data-reference-kind')), rendered: false },
      id: { default: '', parseHTML: (element) => element.getAttribute('data-reference-id') ?? '', rendered: false },
    }
  },
  parseHTML: () => [{ tag: 'span[data-reference-kind][data-reference-id]' }],
  renderHTML({ node }) {
    const kind = kindOf(node.attrs.kind)
    const shown = this.options.shownAs(kind, String(node.attrs.id))
    if (shown.state !== 'ok') return ['span', {}, shown.state === 'loading' ? this.options.neutral().loading : this.options.neutral().unavailable]
    return ['span', { 'data-reference-kind': kind, 'data-reference-id': String(node.attrs.id) }, `${REFERENCE_MARK[kind]} ${shown.title}`]
  },
  renderText({ node }) {
    const kind = kindOf(node.attrs.kind)
    const shown = this.options.shownAs(kind, String(node.attrs.id))
    if (shown.state !== 'ok') return shown.state === 'loading' ? this.options.neutral().loading : this.options.neutral().unavailable
    return new URL(shown.path, window.location.origin).toString()
  },
  addNodeView() {
    const { shownAs, neutral } = this.options
    return ({ node }) => {
      const dom = document.createElement('span')
      dom.className = 'link-chip reference-chip'
      dom.contentEditable = 'false'
      const paint = (kind: ObjectKind, id: string) => {
        dom.dataset.editorReferenceKind = kind
        dom.dataset.editorReferenceId = id
        paintReference(dom, shownAs(kind, id), kind, neutral())
      }
      paint(kindOf(node.attrs.kind), String(node.attrs.id))
      return {
        dom,
        update: (next) => {
          if (next.type !== node.type) return false
          paint(kindOf(next.attrs.kind), String(next.attrs.id))
          return true
        },
      }
    }
  },
})

export const LinkShortcut = Extension.create<Record<string, never>, { open: () => void }>({
  name: 'linkShortcut',
  addStorage() {
    return { open: () => undefined }
  },
  addKeyboardShortcuts() {
    return {
      'Mod-k': () => {
        this.storage.open()
        return true
      },
    }
  },
})

export function editorExtensions(placeholder: () => string, mention?: Partial<MentionOptions>, reference?: Partial<ReferenceOptions>) {
  return [
    StarterKit.configure({
      horizontalRule: false,
      underline: false,
      trailingNode: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: {
        openOnClick: false,
        autolink: false,
        linkOnPaste: true,
        markdownLinks: true,
        protocols: ['http', 'https'],
        validate: isSafeHttpUrl,
        isAllowedUri: (url) => isSafeHttpUrl(url),
      },
    }),
    Mention.configure(mention ?? {}),
    Reference.configure(reference ?? {}),
    LinkShortcut,
    Placeholder.configure({ placeholder }),
  ]
}
