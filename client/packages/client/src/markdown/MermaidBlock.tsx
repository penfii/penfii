import { useEffect, useState } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { CodeBlockView } from './CodeBlockView'

/** A diagram over these limits is never given to the parser; it stays a code block. */
export const MERMAID_MAX_CHARS = 20_000
export const MERMAID_MAX_LINES = 400
export const MERMAID_TIMEOUT_MS = 5000
type State = { kind: 'loading' } | { kind: 'ok'; src: string } | { kind: 'failed'; reason?: string }

/** A parse error, kept apart from a failure to draw: only it says something the writer can fix. */
class DiagramSyntaxError extends Error {}

/** The parser's words in one line: where it stopped and what it expected (`Parse error on line 1 · Expecting …`). */
export function syntaxReason(message: string): string {
  const lines = message.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !/^-*\^$/.test(line))
  const first = (lines[0] ?? '').replace(/:$/, '')
  const last = lines.length > 1 ? lines.at(-1)! : ''
  const reason = last && /^expect/i.test(last) ? `${first} · ${last}` : first
  return reason.length > 300 ? `${reason.slice(0, 299)}…` : reason
}

let counter = 0
let queue: Promise<unknown> = Promise.resolve()

function useDark(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === 'dark')
  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => setDark(root.dataset.theme === 'dark'))
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return dark
}

export function withinMermaidLimits(source: string): boolean {
  return source.length <= MERMAID_MAX_CHARS && source.split('\n').length <= MERMAID_MAX_LINES
}

/**
 * The drawn SVG as an image can show it, or null when it cannot be made into one (the block then shows its source).
 * Mermaid hands over HTML serialization: a `click … href` line becomes `<a xlink:href>` with the xlink namespace never
 * declared, and `<br>`/`&nbsp;` are HTML spellings, so the text is not XML and the picture would not load. Those spellings
 * are mended, the result is parsed as XML (anything still broken is a parse error, never a cut-short picture), links are
 * unwrapped (an image cannot follow them) and it is written out again.
 */
export function imageSvg(svg: string): string | null {
  const mended = svg
    .replace(/<svg\b([^>]*)>/, (tag: string, attributes: string) => (/\sxmlns:xlink=/.test(attributes) ? tag : `<svg${attributes} xmlns:xlink="http://www.w3.org/1999/xlink">`))
    .replace(/<br\s*>/gi, '<br/>')
    .replace(/&nbsp;/g, '&#160;')
  const parsed = new DOMParser().parseFromString(mended, 'image/svg+xml')
  const root = parsed.documentElement
  if (parsed.getElementsByTagName('parsererror').length > 0 || root.localName !== 'svg') return null
  for (const link of [...root.getElementsByTagNameNS('*', 'a')]) link.replaceWith(...link.childNodes)
  // Mermaid draws to the width of its box (width="100%", max-width in the style): as an image that has no size of its
  // own and a small diagram is blown up to the page's width. It gets the size of its viewBox; CSS caps it at the column
  // (CC-16).
  const box = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  const width = root.getAttribute('width')
  if (box.length === 4 && box.every(Number.isFinite) && box[2]! > 0 && box[3]! > 0 && (!width || width.endsWith('%'))) {
    root.setAttribute('width', String(box[2]))
    root.setAttribute('height', String(box[3]))
  }
  const style = (root.getAttribute('style') ?? '').split(';').map((rule) => rule.trim()).filter((rule) => rule !== '' && !/^max-width\s*:/i.test(rule))
  if (style.length > 0) root.setAttribute('style', style.join('; '))
  else root.removeAttribute('style')
  return new XMLSerializer().serializeToString(root)
}

/**
 * A fenced `mermaid` block. The library loads with the first diagram, renders in `strict` mode with text labels (no HTML,
 * no click handlers), and its SVG is shown through an <img> data URL: an image cannot run script or fetch anything, so the
 * diagram is isolated from the page. A failure, a body over the limits or a render over 5 s all fall back to the source as code.
 * Diagrams render one at a time. The theme is read again when it changes.
 */
export function MermaidBlock({ source, onDemand = false, place }: { source: string; onDemand?: boolean; place?: Record<string, string> }) {
  const { t } = useI18n()
  const dark = useDark()
  const allowed = withinMermaidLimits(source)
  const [state, setState] = useState<State>({ kind: 'loading' })
  // In a conversation a body may come from anyone (a webhook too): the diagram is drawn only when the reader asks.
  const [asked, setAsked] = useState(!onDemand)
  useEffect(() => {
    if (!allowed || !asked) return
    let live = true
    setState({ kind: 'loading' })
    const run = async () => {
      const { default: mermaid } = await import('mermaid')
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, flowchart: { htmlLabels: false }, theme: dark ? 'dark' : 'default', maxTextSize: MERMAID_MAX_CHARS, maxEdges: 300 })
      // A syntax error is found before anything is drawn: a failed render leaves its own error picture in the page body.
      try {
        await mermaid.parse(source)
      } catch (error) {
        throw new DiagramSyntaxError(error instanceof Error ? error.message : String(error))
      }
      const id = `mmd-${String(++counter)}`
      try {
        const { svg } = await mermaid.render(id, source)
        const picture = imageSvg(svg)
        if (picture === null) throw new Error('no svg')
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(picture)}`
      } catch (error) {
        document.getElementById(id)?.remove()
        document.getElementById(`d${id}`)?.remove()
        throw error
      }
    }
    // One job at a time: the next diagram starts when this one has really stopped, not when it was given up on after 5 s.
    const slot = queue.then(() => {
      let timer = 0
      const limit = new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error('timeout')), MERMAID_TIMEOUT_MS) })
      const work = run()
      return { work, limit, timer, settled: work.then(() => undefined, () => undefined) }
    })
    queue = slot.then(({ settled }) => settled)
    const job = slot.then(({ work, limit, timer }) => Promise.race([work, limit]).finally(() => window.clearTimeout(timer)))
    job.then((src) => { if (live) setState({ kind: 'ok', src }) }, (error: unknown) => {
      if (live) setState({ kind: 'failed', reason: error instanceof DiagramSyntaxError ? syntaxReason(error.message) : undefined })
    })
    return () => { live = false }
  }, [source, dark, allowed, asked])
  if (onDemand && !asked && allowed) {
    return (
      <div className="md-diagram-ask" {...place}>
        <CodeBlockView language="mermaid" text={source} />
        <button type="button" className="btn btn-sm" onClick={() => setAsked(true)}>{t('markdown.diagramDraw')}</button>
      </div>
    )
  }
  if (state.kind === 'failed' && state.reason && allowed) {
    // The writer is told the diagram is broken and where, above its source (CC-16).
    return (
      <div className="md-diagram-failed" {...place}>
        <p className="md-diagram-error" role="note">{t('markdown.diagramError', { reason: state.reason })}</p>
        <CodeBlockView language="mermaid" text={source} />
      </div>
    )
  }
  if (!allowed || state.kind === 'failed') return <CodeBlockView language="mermaid" text={source} place={place} />
  if (state.kind === 'loading') return <div className="md-diagram" aria-busy="true" role="status" {...place}>{t('markdown.diagramLoading')}</div>
  return <div className="md-diagram md-scroll" {...place}><img src={state.src} alt={t('markdown.diagram')} /></div>
}
