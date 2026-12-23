import { lazy, Suspense, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { CatalogPart, useI18n } from '../../i18n/I18nProvider'
import { CloseIcon } from '../../design/icons'
import { DownloadLink } from './DownloadLink'
import { IconButton } from '../../design/ui'
import { useSheetBack } from '../../design/sheetHistory'
import { CsvTableView, useCsv } from './CsvPreview'
import { ACCESS_CHANGED } from '../attention/accessChanged'
import { RenderBoundary } from '../../ui/RenderBoundary'
// The PDF viewer and PDF.js load when the first PDF is opened, not with the page.
const PdfViewer = lazy(() => import('./pdf/PdfViewer').then((module) => ({ default: module.PdfViewer })))

/** One thing the viewer can show. Images and videos can be paged through; a table or a PDF opens alone. */
export type ViewerItem = {
  kind: 'image' | 'video' | 'csv' | 'pdf'
  src: string
  name: string
}

type Open = { items: ViewerItem[]; index: number }

let current: Open | null = null
const listeners = new Set<(open: Open | null) => void>()

function publish(open: Open | null) {
  current = open
  for (const listener of listeners) listener(open)
}

export function attachmentContentUrl(attachmentId: string): string {
  return `/v1/attachments/${attachmentId}/content`
}

export function openMediaViewer(items: ViewerItem[], index = 0) {
  if (items.length > 0) publish({ items, index: Math.min(Math.max(index, 0), items.length - 1) })
}

export function closeMediaViewer() {
  publish(null)
}

/** The one viewer of the app: images, video, the full table of a CSV file and a PDF. */
export function MediaViewerHost() {
  const { t } = useI18n()
  const [open, setOpen] = useState<Open | null>(current)
  const [videoFailed, setVideoFailed] = useState<string | null>(null)
  // On a phone Back closes the viewer before it leaves the screen, like a sheet.
  useSheetBack(open !== null, closeMediaViewer)

  useEffect(() => {
    listeners.add(setOpen)
    return () => {
      listeners.delete(setOpen)
    }
  }, [])

  // What the person may see has changed: the file on screen is asked for (one byte of it) and closed if it is refused now.
  useEffect(() => {
    const src = open?.items[open.index]?.src
    if (!src) return
    const check = () => {
      void fetch(src, { headers: { Range: 'bytes=0-0' }, cache: 'no-store', credentials: 'include' }).then((answer) => {
        void answer.body?.cancel()
        if ([401, 403, 404].includes(answer.status) && current?.items[current.index]?.src === src) closeMediaViewer()
      }, () => undefined)
    }
    window.addEventListener(ACCESS_CHANGED, check)
    return () => window.removeEventListener(ACCESS_CHANGED, check)
  }, [open])

  const total = open?.items.length ?? 0
  const index = open?.index ?? 0
  function step(by: number) {
    if (!open || total < 2) return
    publish({ items: open.items, index: (open.index + by + total) % total })
  }

  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    document.body.style.overflow = 'hidden'
    if (!(document.activeElement instanceof HTMLElement && document.activeElement.closest('.media-viewer'))) {
      document.querySelector<HTMLElement>('.media-viewer .media-viewer-bar button')?.focus()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // A page number being typed in a PDF is cancelled by its own field first; the viewer closes on the next Escape.
        if (document.activeElement instanceof HTMLElement && document.activeElement.dataset.pageEditing === 'true') return
        event.preventDefault()
        event.stopPropagation()
        closeMediaViewer()
      } else if (event.key === 'Tab') {
        // Focus stays inside the viewer: Tab at the last control goes to the first, Shift+Tab at the first to the last.
        const viewer = document.querySelector<HTMLElement>('.media-viewer')
        const controls = viewer ? [...viewer.querySelectorAll<HTMLElement>('button, a[href], video[controls]')].filter((control) => !control.hasAttribute('disabled')) : []
        const first = controls[0]
        const last = controls[controls.length - 1]
        if (!first || !last) return
        const active = document.activeElement
        if (!viewer?.contains(active)) {
          event.preventDefault()
          first.focus()
        } else if (event.shiftKey && active === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && active === last) {
          event.preventDefault()
          first.focus()
        }
      } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && total > 1 && !(event.target instanceof HTMLMediaElement)) {
        event.preventDefault()
        step(event.key === 'ArrowLeft' ? -1 : 1)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKey, true)
      previousFocus?.focus()
    }
    // `step` reads the latest `open`, which is what this effect is keyed on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (!open) return null
  const item = open.items[open.index]
  if (!item) return null
  return createPortal(
    <div
      className={`image-viewer media-viewer kind-${item.kind}`}
      role="dialog"
      aria-modal="true"
      aria-label={item.kind === 'csv' ? t('composer.csvTitle') : item.kind === 'pdf' ? t('pdf.dialog') : t('composer.viewer')}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeMediaViewer()
      }}
    >
      <header className="media-viewer-bar" onMouseDown={(event) => event.stopPropagation()}>
        <strong title={item.name}>{item.name}</strong>
        {total > 1 ? <span className="media-viewer-count">{index + 1} / {total}</span> : null}
        {/* A PDF has its own download in the toolbar: it is not offered once the file can no longer be read. */}
        {item.kind === 'pdf' ? null : <DownloadLink href={item.src} name={item.name} />}
        <IconButton label={t('composer.closePreview')} onClick={() => closeMediaViewer()}><CloseIcon /></IconButton>
      </header>
      {total > 1 ? (
        <button type="button" className="media-viewer-step prev" aria-label={t('composer.prev')} onMouseDown={(event) => event.stopPropagation()} onClick={() => step(-1)}>‹</button>
      ) : null}
      <div className="media-viewer-stage" onMouseDown={(event) => { if (event.target === event.currentTarget) closeMediaViewer() }}>
        {item.kind === 'image' ? (
          <img key={item.src} src={item.src} alt={item.name} onMouseDown={(event) => event.stopPropagation()} />
        ) : null}
        {item.kind === 'video' ? (
          videoFailed === item.src ? (
            <p className="media-viewer-note" onMouseDown={(event) => event.stopPropagation()}>{t('composer.videoUnavailable')}</p>
          ) : (
            <video
              key={item.src}
              src={item.src}
              controls
              preload="metadata"
              playsInline
              onError={() => setVideoFailed(item.src)}
              onMouseDown={(event) => event.stopPropagation()}
            />
          )
        ) : null}
        {item.kind === 'csv' ? <CsvFull src={item.src} /> : null}
        {item.kind === 'pdf' ? (
          // Inside the dialog: a viewer that cannot be drawn leaves the bar and its close button.
          <RenderBoundary resetKey={item.src}>
            <CatalogPart name="pdf"><Suspense fallback={<p className="media-viewer-note" role="status" aria-live="polite">{t('loading')}</p>}><PdfViewer key={item.src} src={item.src} name={item.name} /></Suspense></CatalogPart>
          </RenderBoundary>
        ) : null}
      </div>
      {total > 1 ? (
        <button type="button" className="media-viewer-step next" aria-label={t('composer.next')} onMouseDown={(event) => event.stopPropagation()} onClick={() => step(1)}>›</button>
      ) : null}
    </div>,
    document.body,
  )
}

function CsvFull({ src }: { src: string }) {
  const { t } = useI18n()
  const csv = useCsv(src, { bytes: 5 * 1024 * 1024, rows: 1000, columns: 50 })
  return (
    <div className="csv-full" onMouseDown={(event) => event.stopPropagation()}>
      {csv.state === 'loading' ? <p className="media-viewer-note">{t('loading')}</p> : null}
      {csv.state === 'failed' ? <p className="media-viewer-note" role="alert">{t('composer.csvLoadFailed')}</p> : null}
      {csv.state === 'ready' ? (
        <>
          <CsvTableView table={csv.table} />
          {csv.table.truncated ? <p className="csv-note">{t('composer.csvTruncated')}</p> : null}
        </>
      ) : null}
    </div>
  )
}
