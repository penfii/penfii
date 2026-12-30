import './markdownEditor.css'
import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { PaperclipIcon } from '../../design/icons'
import { useElementWidth } from '../../design/useElementWidth'
import { isImeKey } from '../../ui/ime'
import { useShortcutHelp } from '../help/ShortcutHelp'
import { applyState } from './apply'
import { inFence, isActive, linkAddress, runFormat, templateCaret, type EditState, type FormatCommand, type FormatLabels } from './format'
import { UploadFailure, failureText } from '../files/UploadFailure'
import { canRetryUpload, failureOf, type UploadFailure as UploadFailureKind } from '../files/useFileUploads'
import { EmojiPicker } from '../emoji/EmojiPicker'
import { caretBox } from './caret'
import { onDisplayChanged } from '../../design/display'
import { belowStickyTools, caretScrollDelta, fitHeight, keyboardIsUp, scrollParent } from './scroll'
import { continueList, indentList } from './lists'
import { placeMenu, type Placement } from './popover'
import { slashHint, slashRows, type SlashRow } from './slash'
import { chordOf, matchShortcut, shortcutText } from './shortcuts'
import { detectTrigger, type Trigger } from './triggers'
import { dropFileLinks, escapeAddress, escapeWords, fileMarkdown, placeFile, referenceMarkdown } from './references'
import { pastedMarkdown } from './paste'
import { EmptyRowOffer } from './EmptyRowOffer'
import { emptyTrailingRow, followArmed, removeRow, restoreRow, tableEnter, tableTab, type ArmedRow } from './tables'
import { isSkipped, mapOffset, namedLabel, toNamed, toNeutral, type LabelEdit, type NameOf } from './names'
import { useResolverVersion, useRichTextEnv } from '../../markdown/env'
import { filterEmoji } from '../emoji/catalog'
import { useFormatOpen } from './formatPreference'

/** The `:` menu is the same in every editor (CC-22): a host may give its own list, never none. */
const EMOJI = { search: filterEmoji }
import { dropStaleRestricted, snapSelection, tokenAtCaret } from './restricted'
import { wrapSelection } from './wrap'
import { useShortConflict } from './conflict'
import { useShowRefusal } from '../../ui/useShowRefusal'
import { markdownContextOf, type Candidate, type EmojiItem, type MarkdownEditorHandle, type MarkdownEditorProps, type UploadSummary } from './types'

type ToolItem = { id: string; label: MessageKey; glyph: string; command?: FormatCommand; special?: 'attach' | 'mention' | 'emoji' | 'template' | 'heading' | 'help' }
const GROUPS: ToolItem[][] = [
  [
    { id: 'heading', label: 'mdEditor.cmd.heading', glyph: 'H', command: { kind: 'heading', level: 2 } },
    { id: 'bold', label: 'mdEditor.cmd.bold', glyph: 'B', command: { kind: 'bold' } },
    { id: 'italic', label: 'mdEditor.cmd.italic', glyph: 'I', command: { kind: 'italic' } },
    { id: 'strike', label: 'mdEditor.cmd.strike', glyph: 'S', command: { kind: 'strike' } },
  ],
  [
    { id: 'quote', label: 'mdEditor.cmd.quote', glyph: '❝', command: { kind: 'quote' } },
    { id: 'code', label: 'mdEditor.cmd.code', glyph: '</>', command: { kind: 'code' } },
    { id: 'codeBlock', label: 'mdEditor.cmd.codeBlock', glyph: '{ }', command: { kind: 'codeBlock' } },
    { id: 'link', label: 'mdEditor.cmd.link', glyph: '🔗', command: { kind: 'link' } },
  ],
  [
    { id: 'bullet', label: 'mdEditor.cmd.bullet', glyph: '•≡', command: { kind: 'bullet' } },
    { id: 'ordered', label: 'mdEditor.cmd.ordered', glyph: '1.', command: { kind: 'ordered' } },
    { id: 'task', label: 'mdEditor.cmd.task', glyph: '☑', command: { kind: 'task' } },
    { id: 'table', label: 'mdEditor.cmd.table', glyph: '▦', command: { kind: 'table' } },
  ],
  [
    { id: 'attach', label: 'mdEditor.cmd.attach', glyph: '📎', special: 'attach' },
    { id: 'mention', label: 'mdEditor.cmd.mention', glyph: '@', special: 'mention' },
    { id: 'emoji', label: 'mdEditor.cmd.emoji', glyph: '☺', special: 'emoji' },
  ],
  // Last, so a narrow toolbar folds it into More first; it opens the shortcut help at the editor's section.
  [{ id: 'help', label: 'shortcuts.open', glyph: '?', special: 'help' }],
]
/** Formats that start a multi-line edit: in a chat the Enter key then breaks lines instead of sending. */
const MULTILINE = new Set(['codeBlock', 'table', 'mermaid', 'bullet', 'ordered', 'task', 'quote'])
const BUTTON_WIDTH = 34
/** A touch screen draws 44px buttons (markdownEditor.css), so fewer fit before More. */
const TOUCH_BUTTON_WIDTH = 46
const coarsePointer = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches

type Row = { key: string; label: string; detail?: string; /** The Markdown a slash entry writes and its chord (PFI-125); kept out of the option's name and given as its description. */ hint?: { syntax?: string; shortcut?: string }; value: unknown; disabled?: boolean }
/** `answers`: the list and question the rows belong to; rows of another question are only shown, never chosen by a key. */
type Source = { status: 'loading' | 'ok' | 'error'; rows: Row[]; answers?: string }
type MenuKind = '/' | '@' | ':' | 'template'
type MenuView = { kind: MenuKind; start: number; end: number; query: string }
type Upload = { key: number; file: File; status: 'uploading' | 'failed'; progress: number; controller: AbortController; failure?: UploadFailureKind; text?: string }

const SHORT_GROW = { maxHeight: '40dvh' }

/** Where each line that is exactly one of `lines` starts. */
function lineStarts(text: string, lines: readonly string[]): number[] {
  const out: number[] = []
  let at = 0
  for (const line of text.split('\n')) {
    if (lines.includes(line)) out.push(at)
    at += line.length + 1
  }
  return out
}

/** The page is scrolled so the line at `offset` is a third down the window, clear of the editor's sticky tools. */
function scrollCaretIntoView(el: HTMLTextAreaElement, offset: number) {
  const caretTop = el.getBoundingClientRect().top + el.clientTop + caretBox(el, offset).top
  scrollParent(el).scrollTop += caretTop - Math.max(Math.round(window.innerHeight / 3), belowStickyTools(el.closest('.md-editor')))
}

const defaultEmojiPicker: NonNullable<MarkdownEditorProps['renderEmojiPicker']> = (onPick, close) => <EmojiPicker onPick={(emoji) => { onPick(emoji); close() }} />

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(function MarkdownEditor(props, ref) {
  const { value, context, submit, label, placeholder, disabled, toolbar, mentions, emoji = EMOJI, templates, files, renderPreview, extraActions, maxBytes } = props
  // A short box (M47): one text line that grows up to about 40% of the window, then scrolls inside.
  const compact = toolbar === 'compact'
  const rows = props.rows ?? (compact ? 1 : 4)
  const grow = props.grow ?? (compact ? SHORT_GROW : undefined)
  const { t } = useI18n()
  const openShortcutHelp = useShortcutHelp()
  const id = useId()
  const area = useRef<HTMLTextAreaElement>(null)
  const attachSlot = useRef<HTMLSpanElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLSpanElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const latest = useRef(props)
  latest.current = props
  const [tab, setTab] = useState<'write' | 'preview'>('write')

  // ---- names in the writing box (M38) -------------------------------------------------------------------------------------
  // The textarea shows the people, Tickets and Docs of the text by the names this reader may see; `value` and everything
  // the Editor hands out (onChange, so drafts, dirty checks, Preview and what is sent) keep the neutral stored form.
  const env = useRichTextEnv()
  useResolverVersion(env)
  // The selection Write comes back to; set to the first caret below.
  const saved = useRef({ start: -1, end: -1, scroll: 0 })
  const nameOf: NameOf = (kind, refId) => {
    const answer = env?.resolver.want(kind, refId)
    return answer?.available && answer.title ? answer.title : undefined
  }
  const named = (text: string) => (env ? toNamed(text, nameOf) : { text, edits: [] as LabelEdit[] })
  const pair = useRef<{ neutral: string; shown: string; edits: LabelEdit[] } | null>(null)
  // Until the writer changes the text, names that arrive late are put in; after that the text is theirs.
  const touched = useRef(false)
  // The text and selection before late names went in: React moves the caret to the end when it sets the new value.
  const renamedFrom = useRef<{ text: string; start: number; end: number } | null>(null)
  if (!pair.current || pair.current.neutral !== value) {
    const next = named(value)
    pair.current = { neutral: value, shown: next.text, edits: next.edits }
  } else if (!touched.current && env) {
    const next = named(value)
    if (next.text !== pair.current.shown) {
      const el = area.current
      const live = el && !el.hidden ? { start: el.selectionStart, end: el.selectionEnd } : { start: saved.current.start, end: saved.current.end }
      renamedFrom.current ??= { text: pair.current.shown, ...live }
      pair.current = { neutral: value, shown: next.text, edits: next.edits }
    }
  }
  const shownText = pair.current.shown
  // PFI-109: the empty last row the add-row tool wrote in this edit, offered for deleting; nothing else is ever a target.
  const [offer, setOffer] = useState<{ kind: 'armed' | 'removed'; row: ArmedRow } | null>(null)
  const lastText = useRef(shownText)
  /** The writer's text, as the textarea holds it, handed out in the stored form. */
  const commit = (text: string) => {
    touched.current = true
    // The row the add-row tool wrote follows the person's own typing, and is let go as soon as it is not that row any more.
    const before = lastText.current
    lastText.current = text
    setOffer((current) => {
      if (current?.kind !== 'armed') return null
      const row = followArmed(current.row, before, text)
      return row ? { kind: 'armed', row } : null
    })
    const neutral = toNeutral(text).text
    pair.current = { neutral, shown: text, edits: [] }
    latest.current.onChange(neutral)
  }
  const neutralOffset = (text: string, offset: number) => mapOffset(toNeutral(text).edits, offset)
  // The selection Write comes back to (and starts with): the end, or where the host asked the writing to start.
  const firstCaret = props.initialCaret ? mapOffset(pair.current.edits, Math.max(0, Math.min(props.initialCaret.offset, value.length))) : shownText.length
  if (saved.current.start < 0) saved.current = { start: firstCaret, end: firstCaret, scroll: 0 }
  // A short box shows Write/Preview and the toolbar only when the person opened them ("서식"); one choice for all of them.
  const [formatOpen, setFormatOpen] = useFormatOpen()
  const toolbarOpen = !compact || formatOpen
  // The offer exists where the table tool does (the toolbar is there) and while the text is still what the person's own typing made.
  const changedElsewhere = offer !== null && shownText !== lastText.current
  const invalidateOffers = Boolean(props.conflict || props.invalidateOffers)
  const offerShown = offer !== null && !invalidateOffers && toolbarOpen && !changedElsewhere && (offer.kind === 'removed' || emptyTrailingRow(shownText, offer.row) !== null)
  useEffect(() => { if (offer && (invalidateOffers || changedElsewhere || (offer.kind === 'armed' && !emptyTrailingRow(shownText, offer.row)))) setOffer(null) }, [offer, invalidateOffers, changedElsewhere, shownText])
  /** Called after the add-row tool wrote a row (`added` = where its line starts) into the box. */
  const armRow = (el: HTMLTextAreaElement, added: number | undefined) => {
    if (added === undefined || !toolbarOpen) return
    const text = el.value.slice(added).split('\n')[0]!
    lastText.current = el.value
    setOffer({ kind: 'armed', row: { offset: added, text } })
  }
  const keepRow = () => { setOffer(null); area.current?.focus({ preventScroll: true }) }
  const deleteRow = () => {
    const el = area.current
    if (!el || offer?.kind !== 'armed') return
    const next = removeRow(el.value, offer.row)
    if (!next) { setOffer(null); return }
    applyState(el, next)
    setOffer({ kind: 'removed', row: offer.row })
  }
  const undoDelete = () => {
    const el = area.current
    if (!el || offer?.kind !== 'removed') return
    const next = restoreRow(el.value, offer.row)
    if (!next) { setOffer(null); return }
    applyState(el, next)
    lastText.current = el.value
    setOffer({ kind: 'armed', row: offer.row })
  }
  const [moreOpen, setMoreOpen] = useState(false)
  const [emojiOpen, setEmojiOpen] = useState(false)
  // The same picker in every place that writes (a grid with search and the recent ones), unless the host brings its own: the button never just types a colon.
  const renderEmojiPicker = props.renderEmojiPicker ?? defaultEmojiPicker
  const [multiline, setMultiline] = useState(false)
  const [sel, setSel] = useState({ start: firstCaret, end: firstCaret })
  const [view, setView] = useState<MenuView | null>(null)
  const viewRef = useRef<MenuView | null>(null)
  const shownLabels = useRef<string[]>([])
  const [selected, setSelected] = useState(0)
  const [source, setSource] = useState<Source>({ status: 'ok', rows: [] })
  const [retryTick, setRetryTick] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const shortConflict = useShortConflict()
  const [askDiscard, setAskDiscard] = useState(false)
  const discardConfirmRef = useRef<HTMLButtonElement>(null)
  const hasConflict = Boolean(props.conflict)
  useEffect(() => {
    if (!hasConflict) setAskDiscard(false)
  }, [hasConflict])
  // The question takes the focus, so a keyboard user answers it where it is asked.
  useEffect(() => {
    if (askDiscard) discardConfirmRef.current?.focus()
  }, [askDiscard])
  const [uploads, setUploads] = useState<Upload[]>([])
  const uploadKey = useRef(0)
  // The trigger the writer closed with Escape. It stays closed while that trigger is typed on (or back); another kind, or
  // another word at the same place (pasted or typed over), is a new trigger and opens its menu.
  const dismissed = useRef<{ start: number; kind: Trigger['kind']; query: string } | null>(null)
  const composing = useRef(false)
  // PFI-127: the space written after a chosen mention is a temporary one. `at` is its index and `base` the text right after
  // it was written. The next typed text (settled once an input method has committed it) that starts with 님 or 께 takes it
  // away, so the honorific sits on the mention; any other typing, a move of the caret or a click makes it an ordinary space.
  const mentionGap = useRef<{ at: number; base: string } | null>(null)
  const settleMentionGap = useCallback(() => {
    const pending = mentionGap.current
    const el = area.current
    if (!pending || !el || composing.current) return
    const { at, base } = pending
    const value = el.value
    if (value === base) {
      if (el.selectionStart !== at + 1 || el.selectionEnd !== at + 1) mentionGap.current = null
      return
    }
    mentionGap.current = null
    const length = value.length - base.length
    const caret = at + 1 + length
    if (length <= 0 || el.selectionStart !== caret || el.selectionEnd !== caret) return
    if (value.slice(0, at + 1) !== base.slice(0, at + 1) || value.slice(caret) !== base.slice(at + 1)) return
    if (!/^[님께]/.test(value.slice(at + 1, caret))) return
    applyState(el, { value: value.slice(0, at) + value.slice(at + 1), start: caret - 1, end: caret - 1 })
  }, [])
  // After Escape the next Tab is the browser's, so a keyboard user can always leave the field (WCAG 2.1.2).
  const tabFree = useRef(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<Placement | null>(null)
  const [placeTick, setPlaceTick] = useState(0)
  const plainPaste = useRef(false)
  const lastArrow = useRef<'back' | 'forward'>('forward')
  const templateRange = useRef<{ start: number; end: number } | null>(null)
  const toolbarWidth = useElementWidth(toolbarRef)
  const [buttonWidth] = useState(() => (coarsePointer() ? TOUCH_BUTTON_WIDTH : BUTTON_WIDTH))

  const labels: FormatLabels = useMemo(() => ({
    bold: t('mdEditor.ph.bold'), italic: t('mdEditor.ph.italic'), strike: t('mdEditor.ph.strike'), code: t('mdEditor.ph.code'),
    link: t('mdEditor.ph.link'), url: t('mdEditor.ph.url'), column: t('mdEditor.ph.column'), heading: t('mdEditor.ph.heading'),
  }), [t])
  const available = { files: Boolean(files) || (compact && Boolean(props.attach)), mentions: Boolean(mentions), emoji: true, templates: Boolean(templates) }

  // ---- the textarea's state ---------------------------------------------------------------------------------------------
  const state = (): EditState => {
    const el = area.current!
    return { value: el.value, start: el.selectionStart, end: el.selectionEnd }
  }
  const run = useCallback((command: FormatCommand, from?: EditState) => {
    const el = area.current
    if (!el || latest.current.disabled) return
    const next = runFormat(command, from ?? { value: el.value, start: el.selectionStart, end: el.selectionEnd }, labels)
    applyState(el, next)
    if (latest.current.submit === 'enter' && MULTILINE.has(command.kind)) setMultiline(true)
    setSel({ start: next.start, end: next.end })
  }, [labels])

  const insertAt = useCallback((text: string, start: number, end: number) => {
    const el = area.current
    if (!el) return
    const v = el.value
    applyState(el, { value: v.slice(0, start) + text + v.slice(end), start: start + text.length, end: start + text.length })
  }, [])

  useImperativeHandle(ref, () => ({
    focus(options) {
      const el = area.current
      if (!el || el.hidden) return false
      el.focus({ preventScroll: !options?.immediate })
      const end = el.value.length
      el.setSelectionRange(end, end)
      return true
    },
    insertText(text) {
      const el = area.current
      if (!el) return
      if (el.hidden) {
        const { start, end } = saved.current
        const shown = pair.current?.shown ?? latest.current.value
        saved.current = { ...saved.current, start: start + text.length, end: start + text.length }
        commit(shown.slice(0, start) + text + shown.slice(end))
        return
      }
      insertAt(text, el.selectionStart, el.selectionEnd)
    },
    getSelection: () => (area.current?.hidden ? { start: saved.current.start, end: saved.current.end } : { start: area.current?.selectionStart ?? 0, end: area.current?.selectionEnd ?? 0 }),
    goToLine(lines, which) {
      const el = area.current
      if (!el) return 0
      const starts = lineStarts(el.value, lines)
      if (starts.length === 0) return 0
      const at = el.hidden ? saved.current.start : el.selectionStart
      // "Next": the first one that starts after the caret's line; the last one wraps to the first.
      const lineEnd = el.value.indexOf('\n', at)
      const target = which === 'next' ? (starts.find((start) => start > (lineEnd < 0 ? el.value.length : lineEnd)) ?? starts[0]!) : starts[0]!
      if (el.hidden) {
        // From Preview: back to Write, the caret there; the effect on the tab puts the page at it.
        saved.current = { ...saved.current, start: target, end: target }
        goTarget.current = target
        showWrite.current()
        return starts.length
      }
      el.setSelectionRange(target, target)
      el.focus({ preventScroll: true })
      scrollCaretIntoView(el, target)
      return starts.length
    },
  }), [insertAt])

  // A growing box follows its text, and its width (a wider window wraps fewer lines).
  const areaWidth = useElementWidth(area)
  useLayoutEffect(() => {
    const el = area.current
    if (grow && el && tab === 'write') fitHeight(el)
  }, [grow, shownText, areaWidth, tab])
  // A new text size or density of Settings changes the height of the same text (PFI-352).
  useEffect(() => {
    if (!grow || tab !== 'write') return
    return onDisplayChanged(() => { if (area.current) fitHeight(area.current) })
  }, [grow, tab])
  // Names put in late: the caret stays by the same words.
  useLayoutEffect(() => {
    const before = renamedFrom.current
    const el = area.current
    renamedFrom.current = null
    if (before === null || !el || !pair.current) return
    const map = (offset: number) => mapOffset(pair.current!.edits, neutralOffset(before.text, offset))
    if (el.hidden) saved.current = { ...saved.current, start: map(before.start), end: map(before.end) }
    else el.setSelectionRange(map(before.start), map(before.end))
  })
  useLayoutEffect(() => {
    const el = area.current
    const at = props.initialCaret
    if (!el || (!props.autoFocus && !at)) return
    const offset = at ? firstCaret : el.value.length
    if (grow) fitHeight(el)
    // The selection before the focus: a focused field scrolls to a new selection by itself, later than this effect.
    el.setSelectionRange(offset, offset)
    el.focus({ preventScroll: at !== undefined })
    if (!at) el.setSelectionRange(offset, offset)
    if (at?.y !== undefined) {
      // The caret's line goes where the reader was looking; the box itself does not scroll when it grows.
      const caretTop = el.getBoundingClientRect().top + el.clientTop + caretBox(el, offset).top
      scrollParent(el).scrollTop += caretTop - Math.max(at.y, belowStickyTools(el.closest('.md-editor')))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // A restricted reference is one piece: a caret or a range never ends inside it. A caret move fires no `select` event, so the
  // document's `selectionchange` is what sees it (a click, an arrow key, a program).
  useEffect(() => {
    const onSelectionChange = () => {
      const el = area.current
      if (!el || document.activeElement !== el || composing.current || !el.value.includes('penfii:restricted/')) return
      const snapped = snapSelection(el.value, el.selectionStart, el.selectionEnd, lastArrow.current)
      if (snapped.start !== el.selectionStart || snapped.end !== el.selectionEnd) el.setSelectionRange(snapped.start, snapped.end)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [])
  // With an on-screen keyboard up (the visible part of the page is much shorter than the window), the caret's line stays above it:
  // a growing box is as tall as its text, so the browser's own scroll to the focused field does not follow the caret (S3, iPhone).
  useEffect(() => {
    const el = area.current
    const viewport = window.visualViewport
    if (!el || !viewport) return
    let frame = 0
    const keep = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const vv = window.visualViewport
        if (document.activeElement !== el || !keyboardIsUp(vv, window.innerHeight) || !vv) return
        const box = caretBox(el, el.selectionEnd)
        const top = el.getBoundingClientRect().top + el.clientTop + box.top - el.scrollTop
        const delta = caretScrollDelta({ top, bottom: top + box.height }, { top: Math.max(vv.offsetTop, belowStickyTools(el.closest('.md-editor'))), bottom: vv.offsetTop + vv.height })
        if (delta) scrollParent(el).scrollTop += delta
      })
    }
    viewport.addEventListener('resize', keep)
    document.addEventListener('selectionchange', keep)
    el.addEventListener('input', keep)
    el.addEventListener('focus', keep)
    return () => {
      cancelAnimationFrame(frame)
      viewport.removeEventListener('resize', keep)
      document.removeEventListener('selectionchange', keep)
      el.removeEventListener('input', keep)
      el.removeEventListener('focus', keep)
    }
  }, [])
  // Text dropped into a token goes beside it: the drop point is the selection when the browser is about to insert.
  useEffect(() => {
    const el = area.current
    if (!el) return
    const onBeforeInput = (event: Event) => {
      const input = event as InputEvent
      // An opening bracket, a quote or a backtick typed over a selection wraps it (PFI-179). Typed, not pasted, dropped or
      // composed: an input method's own text and every other kind of input go on as they were. The same event comes from a
      // physical keyboard and from a phone's text entry.
      if (input.inputType === 'insertText' && typeof input.data === 'string' && input.data.length === 1 && !input.isComposing && !composing.current && !latest.current.disabled && el.selectionStart !== el.selectionEnd) {
        const wrapped = wrapSelection({ value: el.value, start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }, input.data)
        if (wrapped) {
          event.preventDefault()
          if (wrapped.kind === 'wrap') {
            applyState(el, wrapped.state)
            setSel({ start: wrapped.state.start, end: wrapped.state.end })
          }
          return
        }
      }
      if (input.inputType !== 'insertFromDrop' || !el.value.includes('penfii:restricted/')) return
      const snapped = snapSelection(el.value, el.selectionStart, el.selectionEnd, 'forward')
      if (snapped.start !== el.selectionStart || snapped.end !== el.selectionEnd) el.setSelectionRange(snapped.start, snapped.end)
    }
    el.addEventListener('beforeinput', onBeforeInput)
    return () => el.removeEventListener('beforeinput', onBeforeInput)
  }, [])
  // A sent message leaves nothing to continue: the Enter key sends again.
  useEffect(() => {
    if (value === '') setMultiline(false)
  }, [value])

  // ---- Write / Preview --------------------------------------------------------------------------------------------------
  // Where the page was and where the caret was drawn when Preview opened, so Preview can show that place and Write comes
  // back to it; and whether Write was chosen by a click (the writing goes on) or by the arrows of the tab list (focus stays).
  const pageAt = useRef<{ parent: Element; top: number; caretY: number } | null>(null)
  const refocus = useRef(false)
  const goTarget = useRef<number | null>(null)
  const showWrite = useRef<() => void>(() => undefined)
  showWrite.current = () => show('write', true)
  function show(next: 'write' | 'preview', byClick = false) {
    if (next === tab) return
    const el = area.current
    if (next === 'preview' && el) {
      saved.current = { start: el.selectionStart, end: el.selectionEnd, scroll: el.scrollTop }
      const parent = scrollParent(el)
      pageAt.current = { parent, top: parent.scrollTop, caretY: el.getBoundingClientRect().top + el.clientTop + caretBox(el, el.selectionStart).top }
    }
    refocus.current = next === 'write' && byClick
    closeMenu()
    setTab(next)
    props.onTabChange?.(next)
  }
  // Folding "서식" (here or in another short box) hides the tabs: the box goes back to Write.
  useEffect(() => {
    if (compact && !formatOpen && tab === 'preview') setTab('write')
  }, [compact, formatOpen, tab])
  const tabShown = useRef(false)
  useLayoutEffect(() => {
    // On the first render the selection is the opening one (above); only a return from Preview restores it here.
    if (!tabShown.current) { tabShown.current = true; return }
    if (tab !== 'write') return
    const el = area.current
    if (!el) return
    // The selection first: some engines scroll to reveal it, and the saved scroll position must win.
    el.setSelectionRange(Math.min(saved.current.start, el.value.length), Math.min(saved.current.end, el.value.length))
    el.scrollTop = saved.current.scroll
    const page = pageAt.current
    pageAt.current = null
    if (page) page.parent.scrollTop = page.top
    if (refocus.current) el.focus({ preventScroll: true })
    refocus.current = false
    const target = goTarget.current
    goTarget.current = null
    if (target !== null) scrollCaretIntoView(el, target)
  }, [tab])
  // Preview may be drawn a moment later (a lazy renderer): the host places it once it has content.
  useEffect(() => {
    const page = pageAt.current
    const panel = document.getElementById(`${id}-panel-preview`)
    const place = latest.current.onPreviewShown
    if (tab !== 'preview' || !page || !panel || !place) return
    let frame = 0
    let tries = 0
    const attempt = () => {
      if (panel.querySelector('.md-body') || tries > 30) { place(panel, { offset: neutralOffset(pair.current?.shown ?? '', saved.current.start), y: Math.max(page.caretY, belowStickyTools(panel.closest('.md-editor'))) }); return }
      tries += 1
      frame = requestAnimationFrame(attempt)
    }
    frame = requestAnimationFrame(attempt)
    return () => cancelAnimationFrame(frame)
  }, [tab, id])

  // ---- menus ------------------------------------------------------------------------------------------------------------
  function closeMenu() {
    pendingChoice.current = false
    setView(null)
    templateRange.current = null
  }
  /**
   * `@` with a space in it ("@웹 리뉴얼"): the list stays open only while a row on screen already has a label containing what
   * was typed, space included, decided at once from those rows. "@한소라 확인" closes at the space as before, so Enter in chat
   * sends without waiting for any search.
   */
  function spacedMention(value: string, caret: number): Trigger | null {
    const open = viewRef.current
    if (!open || open.kind !== '@' || caret <= open.start) return null
    const query = value.slice(open.start + 1, caret)
    if (!/\s/.test(query) || /^\s|\n|@/.test(query)) return null
    const typed = query.toLocaleLowerCase()
    return shownLabels.current.some((label) => label.toLocaleLowerCase().includes(typed)) ? { kind: '@', start: open.start, query } : null
  }
  function refresh() {
    const el = area.current
    if (!el || el.hidden) return
    setSel({ start: el.selectionStart, end: el.selectionEnd })
    if (templateRange.current) return
    const trigger: Trigger | null = el.selectionStart === el.selectionEnd
      ? detectTrigger(el.value, el.selectionStart) ?? spacedMention(el.value, el.selectionStart)
      : null
    if (!trigger) {
      dismissed.current = null
      setView(null)
      return
    }
    const closed = dismissed.current
    if (closed && closed.start === trigger.start && closed.kind === trigger.kind && (trigger.query.startsWith(closed.query) || closed.query.startsWith(trigger.query))) {
      dismissed.current = { ...closed, query: trigger.query }
      return
    }
    dismissed.current = null
    if (trigger.kind === '@' && !mentions) return
    if (trigger.kind === ':' && !emoji) return
    setView((current) => {
      if (current && current.kind === trigger.kind && current.start === trigger.start && current.query === trigger.query) return current
      if (!current || current.kind !== trigger.kind || current.start !== trigger.start) setSelected(0)
      return { kind: trigger.kind, start: trigger.start, end: el.selectionStart, query: trigger.query }
    })
  }

  const slash = useMemo(() => (view?.kind === '/' ? slashRows(view.query, available) : []), [view, available.files, available.mentions, available.emoji, available.templates]) // eslint-disable-line react-hooks/exhaustive-deps
  const slashLabel = useCallback((row: SlashRow): string => {
    const { item, argText } = row
    const command = row.action.type === 'format' ? row.action.command : null
    if (item.id === 'table' && command?.kind === 'table') return t('mdEditor.slash.table', { rows: String(command.rows ?? 3), cols: String(command.cols ?? 3) })
    if (item.id === 'code' && command?.kind === 'codeBlock') return command.language ? t('mdEditor.slash.code', { language: command.language }) : t('mdEditor.slash.codePlain')
    if (item.id === 'mermaid' && command?.kind === 'mermaid') return t('mdEditor.slash.mermaid', { example: command.example ?? 'flowchart' })
    void argText
    const known: Record<string, MessageKey> = {
      h1: 'mdEditor.slash.h1', h2: 'mdEditor.slash.h2', h3: 'mdEditor.slash.h3', bold: 'mdEditor.cmd.bold', italic: 'mdEditor.cmd.italic', strike: 'mdEditor.cmd.strike',
      quote: 'mdEditor.cmd.quote', bullet: 'mdEditor.cmd.bullet', ordered: 'mdEditor.cmd.ordered', task: 'mdEditor.cmd.task', inlineCode: 'mdEditor.slash.inlineCode',
      link: 'mdEditor.cmd.link', file: 'mdEditor.slash.file', reference: 'mdEditor.slash.reference', emoji: 'mdEditor.cmd.emoji', template: 'mdEditor.cmd.template',
      code: 'mdEditor.slash.codePlain', table: 'mdEditor.cmd.table', mermaid: 'mdEditor.cmd.mermaid',
    }
    return t(known[item.id] ?? 'mdEditor.slash.empty')
  }, [t])

  // Asynchronous lists: `@`, `:` and the template list. An answer that is not the latest question's is dropped.
  const generation = useRef(0)
  const menuKind = view?.kind
  const menuQuery = view?.query ?? ''
  useEffect(() => {
    if (menuKind !== '@' && menuKind !== ':' && menuKind !== 'template') return
    generation.current += 1
    const mine = generation.current
    const controller = new AbortController()
    setSource((current) => ({ ...current, status: 'loading' }))
    const delay = menuKind === 'template' ? 0 : 150
    const timer = setTimeout(() => {
      let request: Promise<Row[]>
      if (menuKind === '@' && mentions) {
        request = mentions.search(menuQuery, controller.signal).then((found) => found.map((c) => ({ key: `${c.kind}:${c.id}`, label: c.label, detail: c.sublabel, value: c })))
      } else if (menuKind === ':' && emoji) {
        request = Promise.resolve(emoji.search(menuQuery, controller.signal)).then((found) => found.map((e) => ({ key: e.name, label: `${e.emoji} :${e.name}:`, value: e })))
      } else if (menuKind === 'template' && templates) {
        request = templates.list(controller.signal).then((found) => found.map((x) => ({ key: x.id, label: x.title, value: x })))
      } else return
      request.then(
        (found) => { if (mine === generation.current) { setSource({ status: 'ok', rows: found, answers: `${menuKind}\u0000${menuQuery}` }); setSelected(0) } },
        () => { if (mine === generation.current && !controller.signal.aborted) setSource({ status: 'error', rows: [], answers: `${menuKind}\u0000${menuQuery}` }) },
      )
    }, delay)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [menuKind, menuQuery, retryTick, mentions, emoji, templates])

  const rowsShown: Row[] = view?.kind === '/'
    ? slash.map((row, index) => ({ key: `${row.item.id}-${index}`, label: slashLabel(row), hint: slashHint(row.item, { text: t('mdEditor.slash.hintText'), title: t('mdEditor.slash.hintTitle') }), value: row }))
    : view ? source.rows : []
  viewRef.current = view
  shownLabels.current = view?.kind === '@' ? rowsShown.map((row) => row.label) : []
  // Rows answering an earlier question (the person typed on since) count as still loading.
  const status: Source['status'] = view?.kind === '/' ? 'ok' : view && source.answers !== `${view.kind}\u0000${view.query}` ? 'loading' : source.status
  const activeIndex = rowsShown.length === 0 ? -1 : Math.min(selected, rowsShown.length - 1)
  const optionId = (index: number) => `${id}-opt-${index}`
  // The arrow keys move the choice through a list that scrolls inside its box: the chosen row is brought into view, so a
  // person who cannot see the rest of the list still sees what Enter will insert.
  useEffect(() => {
    if (activeIndex < 0) return
    menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[activeIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, rowsShown.length])
  // Enter or Tab pressed while the list was loading: chosen once this question's answer is in (or the menu closes on none).
  const pendingChoice = useRef(false)
  useEffect(() => {
    if (!pendingChoice.current || !view || status === 'loading') return
    pendingChoice.current = false
    const row = rowsShown[0]
    if (status === 'ok' && row && !row.disabled) choose(row)
  }, [status, source]) // eslint-disable-line react-hooks/exhaustive-deps

  function choose(row: Row) {
    const el = area.current
    const current = view
    if (!el || !current) return
    const caret = el.selectionStart
    if (current.kind === '/') {
      const picked = row.value as SlashRow
      const base: EditState = { value: el.value.slice(0, current.start) + el.value.slice(caret), start: current.start, end: current.start }
      const action = picked.action
      dismissed.current = null
      if (action.type === 'format') {
        run(action.command, base)
        closeMenu()
        return
      }
      if (action.target === 'mention') {
        // The `@` menu opens by itself from the text this leaves, so the menu is not closed here.
        run({ kind: 'text', text: '@' }, base)
        return
      }
      if (action.target === 'emoji') {
        closeMenu()
        applyState(el, base)
        setEmojiOpen(true)
        return
      }
      if (action.target === 'file') {
        applyState(el, base)
        closeMenu()
        openFiles()
        return
      }
      // The template list: the typed command stays in the text until a template is chosen (Escape keeps it as it is).
      templateRange.current = { start: current.start, end: caret }
      setView({ kind: 'template', start: current.start, end: caret, query: '' })
      setSelected(0)
      return
    }
    if (current.kind === '@' && mentions) {
      const candidate = row.value as Candidate
      const neutral = referenceMarkdown(candidate.kind, candidate.id)
      // The pick shows the name it was picked by; in code (where it is no reference) it stays neutral.
      const name = candidate.name ?? (candidate.kind === 'TICKET' ? undefined : candidate.label)
      const text = neutral && name && !isSkipped(el.value, current.start) ? neutral.replace(/^\[[^\]]*\]/, `[${namedLabel(candidate.kind, name)}]`) : neutral
      closeMenu()
      if (text) {
        insertAt(`${text} `, current.start, caret)
        const live = area.current
        mentionGap.current = live ? { at: current.start + text.length, base: live.value } : null
      }
      return
    }
    if (current.kind === ':') {
      insertAt((row.value as EmojiItem).emoji, current.start, caret)
      closeMenu()
      return
    }
    if (current.kind === 'template' && templates) {
      const range = templateRange.current ?? { start: current.start, end: caret }
      const item = row.value as { id: string }
      // What the command looked like when it was chosen: the text may change before the template arrives.
      const command = area.current?.value.slice(range.start, range.end) ?? ''
      closeMenu()
      const controller = new AbortController()
      templates.load(item.id, controller.signal).then(
        (loaded) => {
          const live = area.current
          if (!live) return
          // The template's own hidden references (valid for its revision only) and its files stay with it.
          const noRefs = dropStaleRestricted(loaded)
          const noFiles = dropFileLinks(named(noRefs.text).text)
          const doc = live.value
          let start = range.start
          let end = range.end
          if (doc.slice(start, end) !== command || command === '') {
            // Typed text moved the command: find it again (the nearest one); if it is gone, add at the caret and replace nothing.
            let found = -1
            for (let at = doc.indexOf(command); command !== '' && at !== -1; at = doc.indexOf(command, at + 1)) {
              if (found === -1 || Math.abs(at - range.start) < Math.abs(found - range.start)) found = at
            }
            if (found === -1) {
              start = live.selectionEnd
              end = start
            } else {
              start = found
              end = found + command.length
            }
          }
          live.focus({ preventScroll: true })
          insertAt(noFiles.text, start, end)
          // The writing starts at the template's first blank, not after its last line (CC-25).
          const caret = start + templateCaret(noFiles.text)
          live.setSelectionRange(caret, caret)
          const dropped = noRefs.dropped + noFiles.dropped
          if (dropped > 0) setNotice(t('mdEditor.template.stripped', { count: dropped }))
        },
        () => setNotice(t('mdEditor.template.failed')),
      )
    }
  }

  // ---- files ------------------------------------------------------------------------------------------------------------
  // The host hears of the counts after the render that changed them: calling it inside the state updater set the host's
  // state while this component rendered (React warns, and the host could see a count that React then threw away).
  const reported = useRef<string>('0/0')
  useEffect(() => {
    const summary: UploadSummary = { uploading: uploads.filter((u) => u.status === 'uploading').length, failed: uploads.filter((u) => u.status === 'failed').length }
    const key = `${String(summary.uploading)}/${String(summary.failed)}`
    if (key === reported.current) return
    reported.current = key
    latest.current.onUploadsChange?.(summary)
  }, [uploads])
  function updateUploads(change: (list: Upload[]) => Upload[]) {
    setUploads(change)
  }
  /** Files chosen together are written in the order chosen, whichever finishes first (CC-24). */
  const batches = useRef(new Map<number, { order: number[]; done: Map<number, string | null> }>())
  function putFile(markdown: string) {
    const el = area.current
    if (el && !el.hidden) {
      // At the end of what is selected, never over it: the writer may have selected text while the file was on its way.
      applyState(el, placeFile(el.value, el.selectionEnd, markdown))
    } else {
      const next = placeFile(pair.current?.shown ?? latest.current.value, saved.current.end, markdown)
      saved.current = { ...saved.current, start: next.start, end: next.end }
      commit(next.value)
    }
  }
  function finished(key: number, markdown: string | null) {
    const batch = batches.current.get(key)
    batches.current.delete(key)
    if (!batch) {
      if (markdown) putFile(markdown)
      return
    }
    batch.done.set(key, markdown)
    while (batch.order.length > 0 && batch.done.has(batch.order[0]!)) {
      const next = batch.done.get(batch.order.shift()!)
      if (next) putFile(next)
    }
  }
  function startUpload(file: File, existing?: Upload): number | null {
    const provider = latest.current.files
    if (!provider) return null
    if (provider.canAttach !== true) {
      setNotice(t('mdEditor.upload.unavailable', { reason: provider.canAttach.reason }))
      return null
    }
    const controller = new AbortController()
    const item: Upload = { key: existing?.key ?? (uploadKey.current += 1), file, status: 'uploading', progress: 0, controller }
    // An empty file is not sent, as in a message's tray: the server would refuse it without saying why.
    if (file.size === 0) {
      updateUploads((list) => [...list, { ...item, status: 'failed', failure: 'empty' }])
      // No upload, so it never finishes: in a batch it would hold back every file chosen after it.
      return null
    }
    updateUploads((list) => [...list.filter((u) => u.key !== item.key), item])
    provider.upload(file, { signal: controller.signal, onProgress: (ratio) => setUploads((list) => list.map((u) => (u.key === item.key ? { ...u, progress: ratio } : u))) }).then(
      (result) => {
        const markdown = fileMarkdown(result)
        if (markdown === null) {
          updateUploads((list) => list.map((u) => (u.key === item.key ? { ...u, status: 'failed', failure: 'rejected', text: failureText('rejected', null, t) } : u)))
          finished(item.key, null)
          return
        }
        updateUploads((list) => list.filter((u) => u.key !== item.key))
        finished(item.key, markdown)
      },
      (error: unknown) => {
        // A failed or cancelled file leaves its batch, so the files after it are not held back; a retry goes on its own.
        finished(item.key, null)
        if (controller.signal.aborted) return
        // The same words as a message's or comment's tray (C-2b); a provider's own message says it when the server did not.
        const failure = failureOf(error)
        const own = failure === 'transfer' && error instanceof Error && error.message ? error.message : failureText(failure, null, t)
        updateUploads((list) => list.map((u) => (u.key === item.key ? { ...u, status: 'failed', failure, text: own } : u)))
      },
    )
    return item.key
  }
  function addFiles(list: File[]) {
    const batch = { order: [] as number[], done: new Map<number, string | null>() }
    for (const file of list) {
      const key = startUpload(file)
      if (key === null) continue
      batch.order.push(key)
      batches.current.set(key, batch)
    }
  }
  function openFiles() {
    const provider = files
    // A short box whose host owns the attach (its tray): the slash menu presses the host's own button, so one choice opens the same picker.
    if (!provider && attachSlot.current) { attachSlot.current.querySelector<HTMLElement>('button:not([disabled])')?.click(); return }
    if (!provider) return
    if (provider.canAttach !== true) {
      setNotice(t('mdEditor.upload.unavailable', { reason: provider.canAttach.reason }))
      return
    }
    fileInput.current?.click()
  }
  useEffect(() => () => uploadsRef.current.forEach((u) => u.controller.abort()), [])
  const uploadsRef = useRef<Upload[]>([])
  uploadsRef.current = uploads

  // ---- keys -------------------------------------------------------------------------------------------------------------
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Whatever an input method is composing, these keys are its own: no menu choice, no send, no cancel.
    if (isImeKey(event)) return
    const el = event.currentTarget
    // Any key that is not a character (Backspace, arrows, Enter ...) or a chord ends the temporary space after a mention; a
    // plain Backspace has then removed just that space, and the next one is the usual one.
    if (mentionGap.current && (event.key.length > 1 || event.ctrlKey || event.metaKey || event.altKey) && !['Shift', 'Dead', 'Unidentified', 'Process'].includes(event.key)) mentionGap.current = null
    // ArrowUp in an empty box: the host may edit the person's last message (CC-27).
    if (!view && event.key === 'ArrowUp' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && el.value === '' && props.onEmptyArrowUp?.()) {
      event.preventDefault()
      return
    }
    if (view) {
      const count = rowsShown.length
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (count > 0) setSelected((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + count) % count)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        if (event.key === 'Tab' && event.shiftKey) return
        // While the list for what was just typed is on its way, the rows on screen are the previous question's: choosing one
        // would mention someone else ("@chl" + Enter gave the person found for "@한소"). The key waits for this question's
        // answer and then takes its first row.
        if (status === 'loading') {
          event.preventDefault()
          pendingChoice.current = true
          return
        }
        const row = rowsShown[activeIndex]
        if (event.key === 'Enter' && !row) { event.preventDefault(); return }
        if (row && !row.disabled) {
          event.preventDefault()
          choose(row)
          return
        }
        if (event.key === 'Tab') { closeMenu(); return }
      }
      if (event.key === 'Escape') {
        // The menu closes and the typed character stays; the panel around the editor does not see this Escape.
        event.preventDefault()
        event.stopPropagation()
        dismissed.current = { start: view.start, kind: view.kind === 'template' ? '/' : view.kind, query: view.query }
        closeMenu()
        return
      }
    }
    // Ctrl+Shift+V pastes the plain text, as everywhere: the paste that follows is not converted.
    plainPaste.current = event.key.toLowerCase() === 'v' && (event.ctrlKey || event.metaKey) && event.shiftKey
    const escapedTab = tabFree.current && event.key === 'Tab'
    tabFree.current = event.key === 'Escape'
    if (event.key === 'Tab' && !event.shiftKey && !escapedTab && !event.ctrlKey && !event.metaKey && !event.altKey && !view) {
      const address = linkAddress(el.value, el.selectionStart, el.selectionEnd, labels.url)
      if (address) {
        event.preventDefault()
        el.setSelectionRange(address.start, address.end)
        return
      }
    }
    if (event.key === 'Tab' && !escapedTab && !event.ctrlKey && !event.metaKey && !event.altKey && !view) {
      // In a table Tab and Shift+Tab go from cell to cell (CC-08); a new row comes after the last cell.
      const cell = tableTab({ value: el.value, start: el.selectionStart, end: el.selectionEnd }, event.shiftKey)
      if (cell) {
        event.preventDefault()
        if (cell.value !== el.value) applyState(el, cell)
        el.setSelectionRange(cell.start, cell.end)
        armRow(el, cell.added)
        return
      }
      // In a list Tab indents and Shift+Tab outdents, in one undo step; Escape then Tab leaves the field.
      const next = indentList({ value: el.value, start: el.selectionStart, end: el.selectionEnd }, event.shiftKey)
      if (next) {
        event.preventDefault()
        if (next.value !== el.value) applyState(el, next)
        else el.setSelectionRange(next.start, next.end)
        return
      }
    }
    if (event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'ArrowUp') lastArrow.current = 'back'
    else if (event.key === 'ArrowRight' || event.key === 'End' || event.key === 'ArrowDown') lastArrow.current = 'forward'
    if ((event.key === 'Backspace' || event.key === 'Delete') && el.selectionStart === el.selectionEnd && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // Next to a restricted reference the key removes all of it, in one undo step.
      const token = tokenAtCaret(el.value, el.selectionStart, event.key === 'Backspace' ? 'back' : 'forward')
      if (token) {
        event.preventDefault()
        applyState(el, { value: el.value.slice(0, token.from) + el.value.slice(token.to), start: token.from, end: token.from })
        return
      }
    }
    const command = matchShortcut(event)
    if (command) {
      event.preventDefault()
      run(command)
      return
    }
    if (event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && context === 'doc') {
      // In a Doc a single newline is a space; Shift+Enter writes a line break that stays one (`\` + newline, M40).
      const caret = el.selectionStart
      const lineBefore = el.value.slice(el.value.lastIndexOf('\n', caret - 1) + 1, caret)
      if (lineBefore.trim() !== '' && !inFence(el.value, caret)) {
        event.preventDefault()
        insertAt('\\\n', caret, el.selectionEnd)
        return
      }
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      props.onSubmit?.()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && submit === 'enter' && !multiline && !inFence(el.value, el.selectionStart)) {
      event.preventDefault()
      props.onSubmit?.()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      // Where Enter makes a newline the list goes on: same indent, next number, unchecked task, same quote depth.
      const next = tableEnter({ value: el.value, start: el.selectionStart, end: el.selectionEnd }) ?? continueList({ value: el.value, start: el.selectionStart, end: el.selectionEnd })
      if (next) {
        event.preventDefault()
        applyState(el, next)
        armRow(el, 'added' in next ? (next as { added?: number }).added : undefined)
        refresh()
        return
      }
    }
    if (event.key === 'Escape' && props.onCancel) {
      event.preventDefault()
      event.stopPropagation()
      props.onCancel()
    }
  }

  /**
   * Where Enter sends, a list start typed at the beginning of a line (`- `, `* `, `1. `) turns on the multi-line mode the
   * list button turns on, with its hint: Enter then goes on with the list and an empty item ends it (M41, CA-14).
   */
  function startsTypedList(el: HTMLTextAreaElement) {
    if (submit !== 'enter' || multiline) return
    const caret = el.selectionStart
    const line = el.value.slice(el.value.lastIndexOf('\n', caret - 1) + 1, caret)
    if (/^[ \t]*(?:[-*+]|\d{1,9}[.)]) (?:\[[ xX]\] )?$/.test(line)) setMultiline(true)
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    mentionGap.current = null
    const el = event.currentTarget
    const raw = event.clipboardData.getData('text/plain')
    const pasted = [...event.clipboardData.files]
    // A clipboard with text and a picture (cells, a selected web page) is text; only a clipboard without text is a file.
    if (pasted.length > 0 && files && raw === '') {
      event.preventDefault()
      addFiles(pasted)
      return
    }
    const text = raw.trim()
    if (el.selectionStart !== el.selectionEnd && /^https?:\/\/\S+$/i.test(text)) {
      // A link pasted over a selection makes that text the link's words.
      event.preventDefault()
      const words = el.value.slice(el.selectionStart, el.selectionEnd)
      insertAt(`[${escapeWords(words)}](${escapeAddress(text)})`, el.selectionStart, el.selectionEnd)
      return
    }
    const plain = plainPaste.current
    plainPaste.current = false
    if (plain || inFence(el.value, el.selectionStart)) return
    const markdown = pastedMarkdown({ html: event.clipboardData.getData('text/html'), text: raw })
    if (markdown === null) return
    event.preventDefault()
    const { selectionStart: start, selectionEnd: end } = el
    if (!markdown.includes('\n')) {
      insertAt(markdown, start, end)
      return
    }
    // A table or several blocks stand on lines of their own, apart from the text around them.
    const before = el.value.slice(0, start)
    const after = el.value.slice(end)
    const lead = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
    const tail = after === '' || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n'
    applyState(el, { value: before + lead + markdown + tail + after, start: start + lead.length + markdown.length, end: start + lead.length + markdown.length })
    if (submit === 'enter') setMultiline(true)
  }
  const dragHasFiles = (event: DragEvent) => files !== undefined && [...event.dataTransfer.types].includes('Files')

  // ---- toolbar ----------------------------------------------------------------------------------------------------------
  const flat = GROUPS.flat().filter((item) => {
    // A short box has attach and emoji in its row, beside the text.
    if (item.special === 'attach') return Boolean(files) && !compact
    if (item.special === 'mention') return Boolean(mentions)
    if (item.special === 'emoji') return !compact
    if (item.special === 'help') return openShortcutHelp !== null
    return true
  })
  const capacity = toolbarWidth === 0 ? flat.length : Math.max(3, Math.floor((toolbarWidth - buttonWidth) / buttonWidth))
  const shown = flat.length <= capacity ? flat : flat.slice(0, capacity)
  const hidden = flat.slice(shown.length)

  function activate(item: ToolItem) {
    setMoreOpen(false)
    if (item.special === 'help') {
      openShortcutHelp?.('editor')
      return
    }
    if (tab !== 'write') return
    if (item.command) {
      run(item.command)
      return
    }
    if (item.special === 'attach') openFiles()
    if (item.special === 'mention') {
      const el = area.current
      if (!el) return
      const s = state()
      const lead = s.start > 0 && !/[\s("']$/.test(s.value.slice(0, s.start)) ? ' @' : '@'
      run({ kind: 'text', text: lead })
    }
    if (item.special === 'emoji') {
      setEmojiOpen((open) => !open)
    }
  }
  // The More menu is where a narrow toolbar keeps the rest of the tools (a phone): it takes the focus when it opens, arrows
  // move in it, Escape gives the focus back to More, and Tab or a press outside closes it.
  // At the window's foot (a composer) the list opens upward instead of being cut off below the toolbar.
  const [moreUp, setMoreUp] = useState(false)
  useLayoutEffect(() => {
    if (!moreOpen) return
    const anchor = moreRef.current
    const list = anchor?.querySelector<HTMLElement>('.md-more-list')
    if (!anchor || !list) return
    const box = anchor.getBoundingClientRect()
    setMoreUp(window.innerHeight - box.bottom < list.offsetHeight + 8 && box.top > window.innerHeight - box.bottom)
  }, [moreOpen])
  // The emoji picker closes with Escape (the focus stays in the text) and with a press outside it; its own buttons and
  // the editor's tools are not "outside".
  useEffect(() => {
    if (!emojiOpen) return
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setEmojiOpen(false)
      area.current?.focus()
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.md-emoji, .md-row-emoji, .md-toolbar')) return
      setEmojiOpen(false)
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', outside)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', outside)
    }
  }, [emojiOpen])
  useEffect(() => {
    if (!moreOpen) return
    moreRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus()
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && moreRef.current?.contains(event.target)) return
      setMoreOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [moreOpen])
  function onMoreKey(event: KeyboardEvent<HTMLDivElement>) {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')]
    const at = items.indexOf(document.activeElement as HTMLElement)
    const go = (index: number) => { event.preventDefault(); items[(index + items.length) % items.length]?.focus() }
    if (event.key === 'ArrowDown') go(at + 1)
    else if (event.key === 'ArrowUp') go(at - 1)
    else if (event.key === 'Home') go(0)
    else if (event.key === 'End') go(items.length - 1)
    else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMoreOpen(false)
      moreButton.current?.focus()
    } else if (event.key === 'Tab') setMoreOpen(false)
  }
  const pressed = (item: ToolItem) => Boolean(item.command && tab === 'write' && isActive(item.command.kind, { value, start: sel.start, end: sel.end }))
  // The shortcut help works everywhere (while previewing, on a disabled editor); the other tools only while writing on an
  // enabled editor. On a narrow toolbar the help is in More, so More stays open for whatever of it works.
  const moreItems = !disabled && tab === 'write' ? hidden : hidden.filter((item) => item.special === 'help')
  function button(item: ToolItem, inMenu = false) {
    const chord = item.command ? chordOf(item.command) : undefined
    const name = t(item.label)
    const unavailable = item.special === 'attach' && files && files.canAttach !== true
    return (
      <button
        key={item.id}
        type="button"
        role={inMenu ? 'menuitem' : undefined}
        className={[inMenu ? 'md-menu-action' : '', item.special === 'help' ? 'keyboard-hint' : ''].filter(Boolean).join(' ') || undefined}
        aria-label={inMenu ? undefined : name}
        aria-pressed={inMenu || !item.command ? undefined : pressed(item)}
        aria-disabled={unavailable || undefined}
        aria-keyshortcuts={chord ? chord.replaceAll('Mod', 'Control').replaceAll('-', '+') : undefined}
        title={item.id === 'heading' ? t('mdEditor.cmd.headingHint') : chord ? `${name} · ${shortcutText(chord)}` : name}
        disabled={item.special === 'help' ? false : disabled || tab !== 'write'}
        onClick={() => activate(item)}
      >
        {/* A glyph with a letter or digit in it ("1.") is drawn by CSS, so the visible text of the button is its name (WCAG 2.5.3). */}
        {item.id === 'ordered'
          ? <span aria-hidden="true" className={`md-glyph md-glyph-${item.id}`} data-glyph={inMenu ? `${item.glyph} ` : item.glyph} />
          : <span aria-hidden="true" className={`md-glyph md-glyph-${item.id}`}>{item.special === 'attach' ? <PaperclipIcon /> : inMenu ? `${item.glyph} ` : item.glyph}</span>}
        {inMenu ? <span>{name}</span> : null}
      </button>
    )
  }

  const bytes = maxBytes ? new TextEncoder().encode(value).length : 0
  const overLimit = typeof maxBytes === 'number' && bytes > maxBytes
  const menuOpen = Boolean(view) && tab === 'write'
  // The textarea cannot be a combobox (ARIA in HTML allows it no role), so the menu is told in a polite live message (CC-20).
  // The chosen row is the textarea's aria-activedescendant; the message carries the count only, no text shown elsewhere.
  const menuNews = !menuOpen || (view?.kind !== '/' && source.status !== 'ok') ? '' : t('mdEditor.menu.count', { count: rowsShown.length })
  // The menu sits at the caret (the trigger character), below it when it fits and above otherwise, inside the visual viewport.
  useLayoutEffect(() => {
    const el = area.current
    const menu = menuRef.current
    const body = el?.closest('.md-editor-body')
    if (!menuOpen || !view || !el || !menu || !body) { setPlace(null); return }
    const box = caretBox(el, view.start)
    const elRect = el.getBoundingClientRect()
    const bodyRect = body.getBoundingClientRect()
    const vv = window.visualViewport
    const viewport = vv ? { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height } : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
    const natural = Math.min(menu.scrollHeight + 2, 224)
    const caret = { left: elRect.left + el.clientLeft + box.left, top: elRect.top + el.clientTop + box.top, width: 0, height: box.height }
    const spot = placeMenu(caret, { width: menu.offsetWidth, height: natural }, viewport)
    const next = { ...spot, left: spot.left - bodyRect.left, top: spot.top - bodyRect.top }
    setPlace((old) => (old && old.left === next.left && old.top === next.top && old.maxHeight === next.maxHeight && old.side === next.side ? old : next))
  }, [menuOpen, view, value, rowsShown.length, status, placeTick])
  useEffect(() => {
    if (!menuOpen) return
    const again = () => setPlaceTick((n) => n + 1)
    const vv = window.visualViewport
    window.addEventListener('scroll', again, true)
    window.addEventListener('resize', again)
    vv?.addEventListener('resize', again)
    vv?.addEventListener('scroll', again)
    return () => {
      window.removeEventListener('scroll', again, true)
      window.removeEventListener('resize', again)
      vv?.removeEventListener('resize', again)
      vv?.removeEventListener('scroll', again)
    }
  }, [menuOpen])
  const listId = `${id}-list`
  const emojiPicker = renderEmojiPicker ? (
    <div className="md-emoji">{renderEmojiPicker((picked) => { setEmojiOpen(false); insertAt(picked, area.current?.selectionStart ?? 0, area.current?.selectionEnd ?? 0) }, () => setEmojiOpen(false))}</div>
  ) : null
  /** A row button works on the text: from Preview it goes back to Write first. */
  function inWrite(action: () => void) {
    if (tab === 'write') { action(); return }
    show('write', true)
    requestAnimationFrame(action)
  }

  // A choice the save waits for sits at the top of the Editor, with the tabs and tools that stay on screen in a long text,
  // not under the text, where in a long Doc it was tens of thousands of pixels away from the person.
  // M63: nothing here drops what the person wrote unless its label says so and it is asked once more.
  const conflict = props.conflict ?? null
  const staleRef = useRef<HTMLDivElement>(null)
  useShowRefusal(conflict !== null, staleRef)
  async function reapplyConflict() {
    if (!conflict) return
    const result = await conflict.onReapply()
    if (!result) return
    const notes = [
      result.conflicts > 0 ? t('mdEditor.conflict.marked', { count: result.conflicts, mine: shortConflict.labels.mine, theirs: shortConflict.labels.theirs }) : '',
      result.dropped > 0 ? t('mdEditor.conflict.refsDropped', { count: result.dropped }) : '',
    ].filter(Boolean)
    setNotice(notes.length > 0 ? notes.join(' ') : null)
    area.current?.focus()
  }
  const staleNotice = conflict ? (
    <div className="md-stale" role="alert" ref={staleRef} tabIndex={-1}>
      {askDiscard ? (
        <>
          <p>{t('mdEditor.conflict.discardAsk')}</p>
          <div className="md-stale-actions">
            <button type="button" ref={discardConfirmRef} className="is-danger" onClick={() => { setAskDiscard(false); conflict.onDiscard() }}>{t('mdEditor.conflict.discardConfirm')}</button>
            <button type="button" onClick={() => setAskDiscard(false)}>{t('mdEditor.conflict.back')}</button>
          </div>
        </>
      ) : (
        <>
          <p>{t('mdEditor.conflict.text')}</p>
          <div className="md-stale-actions">
            <button type="button" onClick={() => void reapplyConflict()}>{t('mdEditor.conflict.reapply')}</button>
            <button type="button" onClick={() => setAskDiscard(true)}>{t('mdEditor.conflict.discard')}</button>
          </div>
        </>
      )}
    </div>
  // A Doc says this itself, with the other writer's name in its marker (M51); the short texts use the Editor's.
  ) : context !== 'doc' && shortConflict.marked(value) ? (
    <p className="md-notice" role="status">{t('mdEditor.conflict.markersLeft', { mine: shortConflict.labels.mine, theirs: shortConflict.labels.theirs })}</p>
  ) : null
  return (
    <div className="md-editor" data-context={context} data-tab={tab} data-multiline={multiline || undefined} data-grow={grow ? true : undefined} data-compact={compact || undefined} data-stacked={(compact && props.stacked) || undefined}>
      <div className="md-top" hidden={!toolbarOpen}>
      <div className="md-head">
        <div className="md-tabs" role="tablist" aria-label={t('mdEditor.tabs')}>
          {(['write', 'preview'] as const).map((name) => (
            <button key={name} type="button" role="tab" id={`${id}-tab-${name}`} aria-selected={tab === name} aria-controls={`${id}-panel-${name}`} tabIndex={tab === name ? 0 : -1} onClick={() => show(name, true)}
              onKeyDown={(event) => {
                // Tabs pattern: the arrows (and Home/End) select the other tab and move the focus to it.
                const next = event.key === 'ArrowRight' || event.key === 'ArrowLeft' ? (name === 'write' ? 'preview' : 'write') : event.key === 'Home' ? 'write' : event.key === 'End' ? 'preview' : null
                if (!next) return
                event.preventDefault()
                show(next)
                document.getElementById(`${id}-tab-${next}`)?.focus()
              }}>
              {t(name === 'write' ? 'mdEditor.write' : 'mdEditor.preview')}
            </button>
          ))}
        </div>
        {props.sendHint ? <span className="md-send-hint keyboard-hint">{props.sendHint}</span> : null}
      </div>
      <div id={`${id}-toolbar`} ref={toolbarRef} className="md-toolbar" role="toolbar" aria-label={t('mdEditor.toolbar')} hidden={!toolbarOpen}
        onMouseDown={(event) => { if (event.target instanceof Element && event.target.closest('button')) event.preventDefault() }}>
        {shown.map((item) => button(item))}
        {hidden.length > 0 ? (
          <span className="md-more" ref={moreRef}>
            <button ref={moreButton} type="button" aria-haspopup="menu" aria-expanded={moreOpen} aria-label={t('mdEditor.more')} title={t('mdEditor.more')} disabled={moreItems.length === 0} onClick={() => setMoreOpen((open) => !open)}><span aria-hidden="true">…</span></button>
            {moreOpen ? (
              <div className={moreUp ? 'md-more-list is-up' : 'md-more-list'} role="menu" aria-label={t('mdEditor.more')} onKeyDown={onMoreKey}>
                {moreItems.map((item) => button(item, true))}
              </div>
            ) : null}
          </span>
        ) : null}
        {emojiOpen && !compact ? emojiPicker : null}
      </div>
      {toolbarOpen ? staleNotice : null}
      {props.stickyNotice}
      </div>
      {toolbarOpen ? null : staleNotice}
      <div className="visually-hidden" aria-live="polite">{menuNews}</div>
      <div className="md-row">
      <div className="md-editor-body">
        <div id={`${id}-panel-write`} role="tabpanel" aria-labelledby={`${id}-tab-write`} hidden={tab !== 'write'}>
          <textarea
            ref={area}
            className="md-textarea"
            value={shownText}
            rows={rows}
            style={typeof grow === 'object' ? { maxHeight: grow.maxHeight } : undefined}
            hidden={tab !== 'write'}
            disabled={disabled}
            placeholder={placeholder}
            aria-label={label}
            aria-describedby={props.describedBy}
            aria-invalid={props.invalid || undefined}
            aria-multiline="true"
            aria-haspopup="listbox"
            aria-controls={menuOpen ? listId : undefined}
            aria-activedescendant={menuOpen && activeIndex >= 0 ? optionId(activeIndex) : undefined}
            onChange={(event) => { setNotice(null); templateRange.current = null; startsTypedList(event.target); commit(event.target.value); if (mentionGap.current) window.setTimeout(settleMentionGap, 0) }}
            onInput={refresh}
            onKeyUp={(event) => { if (!isImeKey(event) && /^(Arrow|Home|End|Page)/.test(event.key)) refresh() }}
            onClick={() => { mentionGap.current = null; refresh() }}
            onSelect={() => { const el = area.current; if (el) { setSel({ start: el.selectionStart, end: el.selectionEnd }); if (mentionGap.current && el.value === mentionGap.current.base) settleMentionGap() } }}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false; if (mentionGap.current) window.setTimeout(settleMentionGap, 0) }}
            onBlur={() => { mentionGap.current = null; if (!templateRange.current) setView(null) }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onDragOver={(event) => { if (dragHasFiles(event)) event.preventDefault() }}
            onDrop={(event) => { if (dragHasFiles(event)) { event.preventDefault(); addFiles([...event.dataTransfer.files]) } }}
          />
          {menuOpen && view ? (
            <div ref={menuRef} className="md-menu" data-side={place?.side} style={place ? { left: place.left, top: place.top, bottom: 'auto', maxHeight: place.maxHeight } : undefined} id={listId} role="listbox" aria-label={t(view.kind === '/' ? 'mdEditor.slash.label' : view.kind === '@' ? 'mdEditor.menu.mention' : view.kind === ':' ? 'mdEditor.menu.emoji' : 'mdEditor.menu.template')} onMouseDown={(event) => event.preventDefault()}>
              {rowsShown.map((row, index) => (
                <div key={row.key} id={optionId(index)} role="option" aria-selected={index === activeIndex} className="md-option" aria-labelledby={row.hint?.syntax || row.hint?.shortcut ? `${optionId(index)}-name` : undefined} aria-describedby={row.hint?.syntax || row.hint?.shortcut ? `${optionId(index)}-hint` : undefined} onMouseDown={() => choose(row)} onMouseMove={() => setSelected(index)}>
                  <span id={`${optionId(index)}-name`} className="md-option-name">{row.label}</span>
                  {row.detail ? <span className="md-option-detail">{row.detail}</span> : null}
                  {row.hint?.syntax || row.hint?.shortcut ? (
                    <span id={`${optionId(index)}-hint`} className="md-option-hint">
                      {row.hint.syntax ? <code>{row.hint.syntax}</code> : null}
                      {row.hint.shortcut ? <kbd>{row.hint.shortcut}</kbd> : null}
                    </span>
                  ) : null}
                </div>
              ))}
              {status === 'loading' ? <div className="md-menu-note" role="status">{t('mdEditor.menu.loading')}</div> : null}
              {status === 'ok' && rowsShown.length === 0 ? <div className="md-menu-note" role="status">{t(view.kind === '/' ? 'mdEditor.slash.empty' : view.kind === 'template' ? 'mdEditor.template.none' : 'mdEditor.menu.empty')}</div> : null}
              {status === 'error' ? (
                <div className="md-menu-note" role="alert">{t('mdEditor.menu.error')} <button type="button" onClick={() => setRetryTick((n) => n + 1)}>{t('mdEditor.menu.retry')}</button></div>
              ) : null}
            </div>
          ) : null}
        </div>
        <div id={`${id}-panel-preview`} role="tabpanel" aria-labelledby={`${id}-tab-preview`} hidden={tab !== 'preview'} className="md-preview">
          {tab === 'preview' ? (value.trim() === '' ? <p className="hint">{t('mdEditor.previewEmpty')}</p> : renderPreview(value, markdownContextOf(context))) : null}
        </div>
      </div>
      {compact ? (
        // The short box's row (M47), in the order of the Tab key: the text, attach, 서식, emoji, then the host's send.
        <div className="md-row-tools">
          {props.attach ? <span ref={attachSlot} className="md-attach-slot">{props.attach}</span> : (files ? (
            <button type="button" className="md-row-button" aria-label={t('mdEditor.cmd.attach')} title={t('mdEditor.cmd.attach')} aria-disabled={files.canAttach !== true || undefined} disabled={disabled} onClick={() => inWrite(openFiles)}>
              <PaperclipIcon />
            </button>
          ) : null)}
          <button type="button" className="md-row-button md-format" aria-label={t('mdEditor.format')} aria-expanded={formatOpen} aria-controls={`${id}-toolbar`} title={t(formatOpen ? 'mdEditor.toolbarHide' : 'mdEditor.toolbarShow')}
            onClick={() => { if (formatOpen && tab === 'preview') show('write', true); setFormatOpen(!formatOpen) }}>
            <span aria-hidden="true" className="md-format-glyph" data-glyph="Aa" />
            <span aria-hidden="true" className="md-format-word">{t('mdEditor.format')}</span>
          </button>
          <span className="md-row-emoji">
              <button type="button" className="md-row-button" aria-label={t('mdEditor.cmd.emoji')} title={t('mdEditor.cmd.emoji')} aria-expanded={emojiOpen} disabled={disabled}
                onClick={() => inWrite(() => { setEmojiOpen((open) => !open) })}>
                <span aria-hidden="true">☺</span>
              </button>
              {emojiOpen ? emojiPicker : null}
          </span>
          {props.send}
        </div>
      ) : null}
      </div>
      {files ? <input ref={fileInput} type="file" hidden multiple accept={files.accept} onChange={(event) => { addFiles([...(event.target.files ?? [])]); event.target.value = ''; area.current?.focus({ preventScroll: true }) }} /> : null}
      {multiline && submit === 'enter' ? (
        <p className="md-multiline" role="status">
          <span className="keyboard-hint">{t('mdEditor.multiline')}</span>
          <button type="button" onClick={() => { setMultiline(false); area.current?.focus() }}>{t('mdEditor.multilineBack')}</button>
        </p>
      ) : null}
      {uploads.length > 0 ? (
        <ul className="md-uploads">
          {uploads.map((u) => (
            <li key={u.key} data-status={u.status}>
              <strong>{u.file.name}</strong>
              {u.status === 'uploading' ? (
                <>
                  <span>{t('mdEditor.upload.uploading')}</span>
                  <progress max={1} value={u.progress} aria-label={u.file.name} />
                  <button type="button" onClick={() => { u.controller.abort(); updateUploads((list) => list.filter((x) => x.key !== u.key)) }}>{t('mdEditor.upload.cancel')}</button>
                </>
              ) : (
                <UploadFailure
                  text={u.text ?? failureText(u.failure ?? 'transfer', null, t)}
                  filename={u.file.name}
                  canRetry={canRetryUpload(u.failure ?? 'transfer')}
                  onRetry={() => startUpload(u.file, u)}
                  onRemove={() => updateUploads((list) => list.filter((x) => x.key !== u.key))}
                />
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <div aria-live="polite" className="md-row-offer-slot">
        {offerShown && tab === 'write' ? <EmptyRowOffer removed={offer?.kind === 'removed'} onKeep={keepRow} onDelete={deleteRow} onUndo={undoDelete} /> : null}
      </div>
      {notice ? <p className="md-notice" role="status">{notice}</p> : null}
      {overLimit && maxBytes ? <p className="md-notice" role="status">{t('mdEditor.limit', { used: String(bytes), max: String(maxBytes) })}</p> : null}
      {extraActions ? <div className="md-actions">{extraActions}</div> : null}
    </div>
  )
})
