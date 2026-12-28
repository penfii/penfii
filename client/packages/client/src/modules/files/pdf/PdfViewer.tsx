import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DownloadLink } from '../../../ui/DownloadLink'
import { useI18n } from '../../../i18n/I18nProvider'
import { useIsMobile } from '../../../design/useIsMobile'
import { Button } from '../../../design/ui'
import type { PdfDocument, PdfFailure, PdfPage } from './pdfEngine'
import { MAX_SCALE, MIN_SCALE, PAGE_GAP, ZOOM_STEP, clampPage, clampScale, columnOf, fitScale, keptPages, outputRatio, pageInView, percent, type Fit, type Size } from './layout'
import { RenderFailure } from '../../../ui/RenderBoundary'

/** PDF.js draws 1 point as 1 pixel at a scale of 1; a screen at 96 dpi shows 1 point as 4/3 pixels, which is what a viewer calls 100%. */
const CSS_UNITS = 96 / 72
/** Used until the page column has been measured (and where nothing is measured). */
const FALLBACK_VIEW: Size = { width: 800, height: 600 }

type Opened = { doc: PdfDocument; first: Size }
type State =
  | { kind: 'loading'; loaded: number; total: number | null }
  | { kind: 'ready'; opened: Opened }
  | { kind: 'failed'; failure: PdfFailure }

function failureOf(error: unknown): PdfFailure {
  const failure = (error as { failure?: unknown } | null)?.failure
  return failure === 'gone' || failure === 'password' || failure === 'module' ? failure : 'failed'
}

/**
 * One page of the column: an empty frame of the page's size until it is near the view, then its canvas. A page that goes out of
 * the kept range gives its canvas back at once, so a long file never holds more than a few pages of pixels.
 */
function PageSlot({ doc, number, scale, size, keep, devicePixelRatio, onSize, onDrawn, onFail }: {
  doc: PdfDocument
  number: number
  scale: number
  size: Size
  keep: boolean
  devicePixelRatio: number
  onSize: (number: number, size: Size) => void
  onDrawn: (number: number, drawn: boolean) => void
  onFail: (failure: PdfFailure) => void
}) {
  const { t } = useI18n()
  const canvas = useRef<HTMLCanvasElement>(null)
  const frame = { width: size.width * scale, height: size.height * scale }
  useEffect(() => {
    if (!keep) return
    const element = canvas.current
    let live = true
    let cancel: (() => void) | null = null
    let page: PdfPage | null = null
    void (async () => {
      try {
        page = await doc.page(number)
        if (!live || !element) return
        onSize(number, page.size)
        const task = page.render(element, scale, outputRatio({ width: page.size.width * scale, height: page.size.height * scale }, devicePixelRatio))
        cancel = task.cancel
        await task.done
        if (live) onDrawn(number, true)
      } catch (error) {
        if (live) onFail(failureOf(error))
      }
    })()
    return () => {
      live = false
      cancel?.()
      page?.release()
      onDrawn(number, false)
      if (element) {
        // A canvas of no size holds no pixels.
        element.width = 0
        element.height = 0
      }
    }
  }, [doc, number, scale, keep, devicePixelRatio, onSize, onDrawn, onFail])
  return (
    <div className="pdf-page" data-page={number} style={{ width: frame.width, height: frame.height }} role="img" aria-label={t('pdf.page.label', { page: String(number) })}>
      {keep ? <canvas ref={canvas} /> : null}
    </div>
  )
}

/**
 * The body of the media viewer for a PDF: a toolbar that stays in place and a column of pages that scrolls. The page is read
 * from the attachment's route, which asks for the person's right to read it again; if that is taken away, what was drawn is
 * dropped and nothing is offered but the way out.
 */
export function PdfViewer({ src, name }: { src: string; name: string }) {
  const { t } = useI18n()
  const mobile = useIsMobile()
  const scroller = useRef<HTMLDivElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<State>({ kind: 'loading', loaded: 0, total: null })
  const [fit, setFit] = useState<Fit>(mobile ? 'width' : 'page')
  const [custom, setCustom] = useState(1)
  const [view, setView] = useState<Size>(FALLBACK_VIEW)
  const [sizes, setSizes] = useState<Readonly<Record<number, Size>>>({})
  const [drawn, setDrawn] = useState<ReadonlySet<number>>(new Set())
  const [current, setCurrent] = useState(1)
  const [top, setTop] = useState(0)
  const [draft, setDraft] = useState<string | null>(null)
  const anchor = useRef(1)

  // Open the file; closing (or another file, or a retry) stops what is still being read and frees the document.
  useEffect(() => {
    const control = new AbortController()
    let opened: PdfDocument | null = null
    setState({ kind: 'loading', loaded: 0, total: null })
    setSizes({})
    setDrawn(new Set())
    setCurrent(1)
    anchor.current = 1
    void (async () => {
      try {
        const engine = await import('./pdfEngine').catch(() => {
          throw Object.assign(new Error('the viewer did not load'), { failure: 'module' })
        })
        const doc = await engine.openPdf(src, {
          signal: control.signal,
          onProgress: (loaded, total) => setState((now) => (now.kind === 'loading' ? { kind: 'loading', loaded, total } : now)),
          // A later read refused or failed: what was drawn goes, whatever the cause (a removed file shows nothing of itself).
          onLost: (failure) => { if (!control.signal.aborted) setState({ kind: 'failed', failure }) },
        })
        opened = doc
        if (control.signal.aborted) return
        const first = (await doc.page(1)).size
        if (control.signal.aborted) return
        setSizes({ 1: first })
        setState({ kind: 'ready', opened: { doc, first } })
      } catch (error) {
        if (!control.signal.aborted) setState({ kind: 'failed', failure: failureOf(error) })
      }
    })()
    return () => {
      control.abort()
      if (opened) void opened.destroy().catch(() => undefined)
    }
  }, [src, attempt])

  // The size of the page column, for the two fits.
  useEffect(() => {
    const element = scroller.current
    if (!element) return
    const measure = () => {
      if (element.clientWidth > 0 && element.clientHeight > 0) setView({ width: element.clientWidth, height: element.clientHeight })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [state.kind])

  const ready = state.kind === 'ready' ? state.opened : null
  const total = ready?.doc.pages ?? 0
  const first = ready?.first
  const base = useMemo<Size>(() => first ?? { width: 612, height: 792 }, [first])
  const scale = fit === 'custom' ? clampScale(custom) : fitScale(fit, base, view)
  const sizeOf = useCallback((number: number): Size => sizes[number] ?? base, [sizes, base])
  const heights = useMemo(() => Array.from({ length: total }, (_, index) => sizeOf(index + 1).height * scale), [total, sizeOf, scale])
  const widest = useMemo(() => Math.max(0, ...Array.from({ length: total }, (_, index) => sizeOf(index + 1).width * scale)), [total, sizeOf, scale])
  const column = useMemo(() => columnOf(heights), [heights])
  const [from, to] = keptPages(column.tops, heights, top, view.height)

  const onSize = useCallback((number: number, size: Size) => {
    setSizes((now) => (now[number]?.width === size.width && now[number]?.height === size.height ? now : { ...now, [number]: size }))
  }, [])
  const onDrawn = useCallback((number: number, now: boolean) => {
    setDrawn((before) => {
      if (before.has(number) === now) return before
      const next = new Set(before)
      if (now) next.add(number)
      else next.delete(number)
      return next
    })
  }, [])
  // A page that cannot be read now means the file's access changed or its source failed: what was drawn goes, whatever the cause.
  const onFail = useCallback((failure: PdfFailure) => setState({ kind: 'failed', failure }), [])

  // Keep the page that was in view in view when the size of the pages changes (zoom, fit, resize).
  useLayoutEffect(() => {
    const element = scroller.current
    if (!element || total === 0) return
    element.scrollTop = Math.max((column.tops[anchor.current - 1] ?? PAGE_GAP) - PAGE_GAP, 0)
    // Only a change of scale moves the column.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scale, total])

  const frame = useRef(0)
  function onScroll() {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      const element = scroller.current
      if (!element) return
      setTop(element.scrollTop)
      const page = pageInView(column.tops, heights, element.scrollTop, element.clientHeight || view.height)
      anchor.current = page
      setCurrent(page)
    })
  }
  useEffect(() => () => cancelAnimationFrame(frame.current), [])

  function goTo(number: number) {
    const page = clampPage(number, total)
    anchor.current = page
    setCurrent(page)
    const element = scroller.current
    if (element) {
      element.scrollTop = Math.max((column.tops[page - 1] ?? PAGE_GAP) - PAGE_GAP, 0)
      setTop(element.scrollTop)
    }
  }
  function zoom(by: number) {
    anchor.current = current
    setCustom(clampScale(scale * by))
    setFit('custom')
  }

  if (state.kind === 'failed') {
    const { failure } = state
    if (failure === 'module') return <div className="pdf-viewer" onMouseDown={(event) => event.stopPropagation()}><RenderFailure /></div>
    return (
      <div className="pdf-viewer" onMouseDown={(event) => event.stopPropagation()}>
        <div className="pdf-failure" role="alert">
          <p>{t(failure === 'gone' ? 'pdf.gone' : failure === 'password' ? 'pdf.password' : 'pdf.failed')}</p>
          <div className="pdf-failure-actions">
            {/* The original is offered where the file can still be read; not after access went away. */}
            {failure === 'failed' ? <Button type="button" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>{t('pdf.retry')}</Button> : null}
            {failure !== 'gone' ? <DownloadLink href={src} name={name} /> : null}
          </div>
        </div>
      </div>
    )
  }

  const loadingPercent = state.kind === 'loading' ? percent(state.loaded, state.total) : null
  const drawing = ready !== null && !drawn.has(current)
  const status = state.kind === 'loading'
    ? (loadingPercent === null ? t('pdf.loading') : t('pdf.loadingProgress', { percent: String(loadingPercent) }))
    : drawing
      ? t('pdf.loadingPage', { page: String(current) })
      : ''
  const zoomPercent = Math.round((scale / CSS_UNITS) * 100)
  const commit = () => {
    const wanted = Number.parseInt(draft ?? '', 10)
    setDraft(null)
    if (Number.isFinite(wanted)) goTo(wanted)
  }

  return (
    <div className="pdf-viewer" onMouseDown={(event) => event.stopPropagation()}>
      <div className="pdf-toolbar" role="toolbar" aria-label={t('pdf.toolbar')}>
        <button type="button" className="pdf-tool" aria-label={t('pdf.prev')} disabled={!ready || current <= 1} onClick={() => goTo(current - 1)}>‹</button>
        {mobile ? (
          <span className="pdf-pageof">{ready ? t('pdf.pageOf', { page: String(current), total: total }) : ''}</span>
        ) : (
          <span className="pdf-pageedit">
            <input
              className="pdf-page-input"
              inputMode="numeric"
              aria-label={t('pdf.page')}
              disabled={!ready}
              value={draft ?? String(current)}
              data-page-editing={draft !== null ? 'true' : undefined}
              onChange={(event) => setDraft(event.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commit()
                } else if (event.key === 'Escape' && draft !== null) {
                  // The edit ends here; the viewer stays open until the next Escape.
                  event.preventDefault()
                  event.stopPropagation()
                  setDraft(null)
                }
              }}
              onBlur={() => setDraft(null)}
            />
            <span aria-hidden="true">/ {ready ? total : '–'}</span>
          </span>
        )}
        <button type="button" className="pdf-tool" aria-label={t('pdf.next')} disabled={!ready || current >= total} onClick={() => goTo(current + 1)}>›</button>
        <span className="pdf-sep" aria-hidden="true" />
        <button type="button" className="pdf-tool" aria-label={t('pdf.zoomOut')} disabled={!ready || scale <= MIN_SCALE} onClick={() => zoom(1 / ZOOM_STEP)}>−</button>
        <span className="pdf-zoom" aria-label={t('pdf.zoom', { percent: String(zoomPercent) })}>{zoomPercent}%</span>
        <button type="button" className="pdf-tool" aria-label={t('pdf.zoomIn')} disabled={!ready || scale >= MAX_SCALE} onClick={() => zoom(ZOOM_STEP)}>+</button>
        <button type="button" className="pdf-tool pdf-fit" aria-pressed={fit === 'width'} disabled={!ready} onClick={() => { anchor.current = current; setFit('width') }}>{t('pdf.fitWidth')}</button>
        <button type="button" className="pdf-tool pdf-fit" aria-pressed={fit === 'page'} disabled={!ready} onClick={() => { anchor.current = current; setFit('page') }}>{t('pdf.fitPage')}</button>
        <DownloadLink href={src} name={name} />
      </div>
      <p className="pdf-status" role="status" aria-live="polite">{status}</p>
      <div ref={scroller} className="pdf-scroll" tabIndex={0} aria-label={t('pdf.pages')} onScroll={onScroll}>
        {ready ? (
          <div className="pdf-column" style={{ width: Math.max(widest + PAGE_GAP * 2, 0), minHeight: column.height }}>
            {Array.from({ length: total }, (_, index) => {
              const number = index + 1
              return (
                <PageSlot
                  key={number}
                  doc={ready.doc}
                  number={number}
                  scale={scale}
                  size={sizeOf(number)}
                  keep={number >= from && number <= to}
                  devicePixelRatio={typeof window === 'undefined' ? 1 : window.devicePixelRatio}
                  onSize={onSize}
                  onDrawn={onDrawn}
                  onFail={onFail}
                />
              )
            })}
          </div>
        ) : null}
      </div>
    </div>
  )
}
