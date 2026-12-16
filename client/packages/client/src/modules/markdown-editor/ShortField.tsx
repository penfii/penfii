import { Suspense, forwardRef, lazy, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { shortLength, shortState, type ShortState } from './shortCount'
import type { MarkdownEditorHandle } from './types'

const MarkdownView = lazy(() => import('../../markdown/MarkdownView').then((module) => ({ default: module.MarkdownView })))
const MarkdownEditor = lazy(() => import('./MarkdownEditor').then((module) => ({ default: module.MarkdownEditor })))

/**
 * The short form of the shared Markdown Editor for the short text fields (PFI-106): a Sprint goal, a description, a
 * reason. It starts as one line like the chat composer and grows with the text; "서식" opens the toolbar and
 * Write/Preview. A host offers no mentions, references or attachments here. The text is the Markdown source, never
 * trimmed, cut or rewritten (typing, an input method and a paste keep everything, and Undo with it); `maxChars` is the
 * host's limit, counted as the server counts (`shortCount`). While writing the field shows the count under the box
 * (PFI-118), marked near the limit and over it in words, not only in colour; `counter: 'over'` shows it only when over
 * (a technical guard, not a product limit). A screen reader hears a change of state once, after typing pauses.
 */
export const ShortMarkdownField = forwardRef<MarkdownEditorHandle, {
  value: string
  onChange: (value: string) => void
  label: string
  placeholder?: string
  disabled?: boolean
  autoFocus?: boolean
  maxChars?: number
  /** Ids of the host's own messages about the text (an error), added to the count for `aria-describedby`. */
  describedBy?: string
  /** `always` (default): the count while writing; `over`: only when the text is over `maxChars`. */
  counter?: 'always' | 'over'
  /** Ctrl or ⌘ with Enter. */
  onSubmit?: () => void
  /** Escape in the text. */
  onCancel?: () => void
  /** The host's own Save and Cancel, in the box's last row. */
  send?: ReactNode
  /** What Preview shows for the text; the shared Renderer when not given. */
  preview?: (source: string) => ReactNode
}>(function ShortMarkdownField({ value, onChange, label, placeholder, disabled, autoFocus, maxChars, counter = 'always', describedBy, onSubmit, onCancel, send, preview }, ref) {
  const counterId = useId()
  const length = maxChars === undefined ? 0 : shortLength(value)
  const state: ShortState = maxChars === undefined ? 'normal' : shortState(length, maxChars)
  const shown = maxChars !== undefined && (counter === 'always' || state === 'over')
  return (
    <div className="short-markdown-field" data-short-markdown="">
      <Suspense fallback={<textarea className="short-markdown-fallback" rows={1} aria-label={label} placeholder={placeholder} value={value} readOnly />}>
        <MarkdownEditor
          ref={ref}
          context="comment"
          toolbar="compact"
          submit="none"
          grow={{ maxHeight: '40dvh' }}
          rows={1}
          value={value}
          onChange={onChange}
          onSubmit={onSubmit}
          onCancel={onCancel}
          send={send}
          describedBy={[shown ? counterId : null, describedBy ?? null].filter(Boolean).join(' ') || undefined}
          invalid={state === 'over'}
          disabled={disabled}
          autoFocus={autoFocus}
          label={label}
          placeholder={placeholder}
          renderPreview={(source, context) => (preview ? preview(source) : <Suspense fallback={null}><MarkdownView source={source} context={context} /></Suspense>)}
        />
      </Suspense>
      {maxChars !== undefined ? <ShortCount id={counterId} length={length} max={maxChars} state={state} shown={shown} quiet={counter === 'over' ? 'near' : null} /> : null}
    </div>
  )
})

/** How long a pause in typing is before a change of state is said. */
export const SHORT_COUNT_SAY_MS = 700

/**
 * The count under a short field. The visible line describes the text (`aria-describedby`) and is not live; one polite
 * status says a change of state once typing pauses: near the limit, over it, back within it. A state the text leaves again
 * before the pause is never said, and the state the field opened in is not said at all.
 */
function ShortCount({ id, length, max, state, shown, quiet }: { id: string; length: number; max: number; state: ShortState; shown: boolean; quiet: ShortState | null }) {
  const { t } = useI18n()
  const left = Math.max(0, max - length)
  const over = Math.max(0, length - max)
  const vars = { count: String(length), max: String(max), left: String(left), over: String(over) }
  const [news, setNews] = useState('')
  const said = useRef(state)
  useEffect(() => {
    if (state === said.current) return
    const timer = window.setTimeout(() => {
      const from = said.current
      said.current = state
      const next = state === 'over'
        ? t('mdEditor.shortSayOver', vars)
        : from === 'over'
          ? t('mdEditor.shortSayBack')
          : state === 'near' && quiet !== 'near'
            ? t('mdEditor.shortSayNear', vars)
            : ''
      if (!next) return
      // Emptied first, so the same sentence said again later is still a change for the screen reader.
      setNews('')
      window.setTimeout(() => setNews(next), 30)
    }, SHORT_COUNT_SAY_MS)
    return () => window.clearTimeout(timer)
    // The numbers in the sentence are the ones when typing pauses.
  }, [state, length]) // eslint-disable-line react-hooks/exhaustive-deps
  const text = state === 'over' ? t('mdEditor.shortOver', vars) : state === 'near' ? t('mdEditor.shortNear', vars) : t('mdEditor.shortCount', vars)
  return (
    <>
      {shown ? <p id={id} className="short-count" data-state={state}>{text}</p> : null}
      <span className="visually-hidden" role="status" data-short-count-news="">{news}</span>
    </>
  )
}

/** What a short field reads as: the shared Renderer, with the text shown at once while it loads. */
export function ShortMarkdownView({ source }: { source: string }) {
  return (
    <div className="short-markdown-view">
      <Suspense fallback={<p>{source}</p>}>
        <MarkdownView source={source} context="conversation" />
      </Suspense>
    </div>
  )
}

/** One plain line of a short text for a list or a card: the shared excerpt (loaded when needed), never the raw markup. */
export function ShortMarkdownSummary({ source, max = 140 }: { source: string; max?: number }) {
  const [done, setDone] = useState<{ source: string; max: number; text: string } | null>(null)
  useEffect(() => {
    let live = true
    void import('../../markdown/excerpt').then((module) => { if (live) setDone({ source, max, text: module.markdownExcerpt(source, max) }) })
    return () => { live = false }
  }, [source, max])
  return <>{done?.source === source && done.max === max ? done.text : source.replace(/\s+/g, ' ').trim().slice(0, max)}</>
}
