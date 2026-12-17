import type { ReactNode } from 'react'
import type { Reapplied } from './restrictedMerge'

/** The same names the shared Renderer (PFI-098) takes, so Preview and the read view agree on line breaks. */
export type EditorContext = 'doc' | 'ticket-description' | 'ticket-create' | 'comment' | 'chat' | 'thread' | 'message-edit'

/**
 * What submits (`onSubmit`):
 * - `enter`: a new chat or thread message. Enter sends, Shift+Enter breaks the line, and a multi-line edit (a code block,
 *   a table, a list started from the toolbar or the slash menu) switches Enter to a line break until the writer goes back.
 * - `mod-enter`: comments, docs, tickets and the edit of a message or a reply (PFI-102). Enter breaks the line, Ctrl or ⌘ with Enter submits.
 * - `none`: the host owns saving (a Save button); Ctrl or ⌘ with Enter still calls `onSubmit` when it is given.
 */
export type MarkdownContext = 'document' | 'conversation'

export function markdownContextOf(context: EditorContext): MarkdownContext {
  return context === 'doc' ? 'document' : 'conversation'
}

export type SubmitMode = 'enter' | 'mod-enter' | 'none'

/** `label` and `sublabel` are for the menu only; they are never written into the text. */
/** `name`: what the writing box shows for the pick (M38): a person's name, a Ticket's `KEY title`, a Doc's title. */
export type Candidate = { kind: 'USER' | 'TICKET' | 'DOC'; id: string; label: string; sublabel?: string; name?: string }

/**
 * `@` menu. A pick is written in the stored form of CONTRACT.md 2.2 with its neutral label (`[@](penfii:user/<id>)`,
 * `[#](penfii:ticket/<id>)`, `[doc](penfii:doc/<id>)`). Picking stores and notifies nothing: the host saves.
 */
export type MentionProvider = {
  search: (query: string, signal: AbortSignal, kind?: Candidate['kind']) => Promise<Candidate[]>
}

export type EmojiItem = { emoji: string; name: string }
/** `:` menu. The pick is inserted as the Unicode character. */
export type EmojiProvider = { search: (query: string, signal: AbortSignal) => Promise<EmojiItem[]> | EmojiItem[] }

/** `/template`: Markdown text only. Loading must not attach or share files. */
export type TemplateProvider = {
  list: (signal: AbortSignal) => Promise<Array<{ id: string; title: string }>>
  load: (id: string, signal: AbortSignal) => Promise<string>
}

/** The file as the server knows it once the upload finished; the Editor writes the link (CONTRACT.md 3) only then. */
export type UploadResult = { id: string; name: string; kind: 'image' | 'video' | 'audio' | 'file' }
/** Picking, pasting and dropping files. */
export type FileProvider = {
  /** `true`, or why files cannot be attached to this target (shown to the writer; nothing is widened). */
  canAttach: true | { reason: string }
  accept?: string
  upload: (file: File, control: { signal: AbortSignal; onProgress: (ratio: number) => void }) => Promise<UploadResult>
}

export type UploadSummary = { uploading: number; failed: number }

export interface MarkdownEditorProps {
  /** The Markdown source. The only state: it is never trimmed or rewritten. */
  value: string
  /** The writer's edits only (not a tab switch, a menu opening or a Preview). */
  onChange: (value: string) => void
  context: EditorContext
  submit: SubmitMode
  /** The host checks and sends or saves; the editor never does either on its own. */
  onSubmit?: () => void
  /** Escape in the text with no menu open and no input method composing. Without it Escape is left to the page. */
  onCancel?: () => void
  label: string
  placeholder?: string
  autoFocus?: boolean
  disabled?: boolean
  rows?: number
  /**
   * `full` shows the toolbar always (docs, tickets). `compact` is a short box (messages, thread replies, comments, message
   * edits; M47): one text line with attach, "서식", emoji and the host's `send` in one row; "서식" shows Write/Preview and
   * the toolbar, one remembered choice for all short boxes. It starts at one row and grows up to 40% of the window.
   */
  toolbar: 'full' | 'compact'
  /** A short box's attach control (the host's own tray). Without it the Editor's own attach button, when `files` is given. */
  attach?: ReactNode
  /** A short box's last controls in its row: send, or save and cancel. */
  send?: ReactNode
  /** A short box whose row is a line of its own under the text, however long the text grows (the chat composer, PFI-161). */
  stacked?: boolean
  /** The key that sends and the key that breaks the line, said at the right end of the open Write/Preview head (PFI-161). */
  sendHint?: string
  /** Ids of what describes the text (a count, an error), for the text's `aria-describedby`. */
  describedBy?: string
  /** The text is not valid as it is (`aria-invalid`), for example over its limit. */
  invalid?: boolean
  /** ArrowUp in an empty box, with no menu open and no input method composing; true when the host used it. */
  onEmptyArrowUp?: () => boolean
  mentions?: MentionProvider
  /** The `:` menu's list; the app's emoji catalog when not given (CC-22). */
  emoji?: EmojiProvider
  /** An emoji picker of the host for the toolbar button (a grid). Without it the button is left out when there is no `emoji` provider either. */
  renderEmojiPicker?: (onPick: (emoji: string) => void, close: () => void) => ReactNode
  templates?: TemplateProvider
  files?: FileProvider
  onUploadsChange?: (summary: UploadSummary) => void
  /**
   * The host's `<MarkdownView/>` (PFI-098), injected so the Editor does not carry the renderer. It gets the renderer's own
   * context (`doc` is `document`, every other place is `conversation`), so Preview shows what the read view shows.
   */
  renderPreview: (markdown: string, context: MarkdownContext) => ReactNode
  /**
   * Set while a save waits because someone else saved first (M63). The text stays exactly as written, hidden references
   * included. The editor offers: my changes re-applied on top of the latest (references carried where they can be, see
   * `restrictedMerge`), or my changes dropped for the latest, which the button says and which is asked once more. The host
   * keeps Save off until one is used, and while marked lines (`hasConflictMarkers`) remain.
   */
  conflict?: { onReapply: () => Reapplied | null | Promise<Reapplied | null>; onDiscard: () => void } | null
  /** A host noticed a save conflict even when it renders that conflict outside this editor (Docs). */
  invalidateOffers?: boolean
  /** Host buttons under the text (send, attach, counters). */
  extraActions?: ReactNode
  /** The byte limit the host enforces; the editor only says when the text is over it. */
  maxBytes?: number | null
  onTabChange?: (tab: 'write' | 'preview') => void
  /**
   * The box grows with its text instead of scrolling inside; `rows` is its smallest height (one row for a one-line box).
   * `{ maxHeight }` (any CSS length, e.g. `'40dvh'`) caps it, and the box scrolls inside past that; `true` has no cap (the
   * page scrolls). A host may also cap it in its CSS.
   */
  grow?: boolean | { maxHeight: string }
  /**
   * Where the writing starts when the editor opens: the caret at `offset` of `value`, and the page scrolled so that the
   * caret's line is drawn `y` pixels from the top of the window (where the reader was looking). Without it, the end.
   */
  initialCaret?: { offset: number; y?: number }
  /** A notice kept with the tabs and tools (it sticks with them while the page scrolls): the Doc's marked overlaps. */
  stickyNotice?: ReactNode
  /**
   * Preview was drawn after Write: the host may scroll it so that the place of the caret (`offset` in the text, drawn `y`
   * pixels from the top of the window while writing) shows where the caret was. Back in Write, the page returns to where it was.
   */
  onPreviewShown?: (panel: HTMLElement, caret: { offset: number; y: number }) => void
}

export interface MarkdownEditorHandle {
  focus: (options?: { immediate?: boolean }) => boolean
  /** Inserts at the selection as one undo step (an emoji picked outside, a quoted text). */
  insertText: (text: string) => void
  getSelection: () => { start: number; end: number }
  /**
   * Puts the caret at the start of the first line that is exactly one of `lines` ("first"), or of the next one after the
   * caret's line, the last wrapping to the first ("next"); the page is scrolled to it and the focus is in the text. From
   * Preview the editor goes back to Write. Returns how many such lines there are (0: the caret did not move).
   */
  goToLine: (lines: readonly string[], which: 'first' | 'next') => number
}
