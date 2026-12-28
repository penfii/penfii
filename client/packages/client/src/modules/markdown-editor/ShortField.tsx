import { Suspense, forwardRef, lazy, useEffect, useId, useState, type ReactNode } from 'react'
import { ShortCount } from '../../ui/ShortCountLine'
import { shortLength, shortState, type ShortState } from '../../ui/shortCount'
import type { MarkdownEditorHandle } from './types'
import { withTexts } from '../../i18n/withTexts'
import { useCatalogPart } from '../../i18n/I18nProvider'
import { LazyMarkdownView, loadMarkdownView } from '../../markdown/LazyMarkdownView'
import type { MarkdownViewProps } from '../../markdown/MarkdownView'
import { RenderFailure } from '../../ui/RenderBoundary'

const loadEditor = withTexts(() => import('./MarkdownEditor'), 'MarkdownEditor')
const MarkdownEditor = lazy(async () => ({ default: (await loadEditor()).MarkdownEditor }))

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
          renderPreview={(source, context) => (preview ? preview(source) : <ShortView source={source} context={context} pending={null} />)}
        />
      </Suspense>
      {maxChars !== undefined ? <ShortCount id={counterId} length={length} max={maxChars} state={state} shown={shown} quiet={counter === 'over' ? 'near' : null} /> : null}
    </div>
  )
})

/** The Renderer with its texts, which are a part of the catalog: both are fetched side by side. */
function ShortView({ source, context, pending }: { source: string; context: MarkdownViewProps['context']; pending: ReactNode }) {
  const texts = useCatalogPart('pages')
  useEffect(() => { void loadMarkdownView() }, [])
  if (texts === 'failed') return <RenderFailure />
  return texts === 'ready' ? <LazyMarkdownView source={source} context={context} pending={pending} /> : <>{pending}</>
}

/** What a short field reads as: the shared Renderer, with the text shown at once while it loads. */
export function ShortMarkdownView({ source }: { source: string }) {
  return (
    <div className="short-markdown-view">
      <ShortView source={source} context="conversation" pending={<p>{source}</p>} />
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
