/// <reference types="vite/client" />
/**
 * The one place that talks to PDF.js. It is loaded only when a PDF is opened (`import('./pdfEngine')`), so the library, its worker
 * and its data files are never part of the first load.
 *
 * The bytes are read from the attachment's own content route, which checks the person's right to read on every request (the
 * first one below and each range PDF.js asks for afterwards). Nothing is converted or stored on the server.
 *
 * The ranges are read here, not by PDF.js's own network layer: a refused range (the person lost the right to read, the file was
 * removed) is then known at once and ends the view, instead of leaving PDF.js waiting for bytes that never come.
 */
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'

/**
 * Why a PDF cannot be shown. `gone`: the person may not read it (any more) or it is no longer there; nothing of it stays on screen.
 * `module`: the viewer's own code did not load, which says nothing about the file.
 */
export type PdfFailure = 'gone' | 'password' | 'module' | 'failed'

export class PdfLoadError extends Error {
  readonly failure: PdfFailure
  constructor(failure: PdfFailure, message?: string) {
    super(message ?? failure)
    this.name = 'PdfLoadError'
    this.failure = failure
  }
}

/** The statuses that mean this person may not read the file now, or it no longer exists. */
const GONE = new Set([401, 403, 404, 410])

export function failureOfStatus(status: number): PdfFailure {
  return GONE.has(status) ? 'gone' : 'failed'
}

/** The failure a PDF.js error stands for. */
export function classify(error: unknown): PdfLoadError {
  if (error instanceof PdfLoadError) return error
  const named = error as { name?: string; status?: number } | null
  if (named?.name === 'PasswordException') return new PdfLoadError('password')
  if (named?.name === 'MissingPDFException') return new PdfLoadError('gone')
  if (named?.name === 'ResponseException' || named?.name === 'UnexpectedResponseException') return new PdfLoadError(failureOfStatus(named.status ?? 0))
  return new PdfLoadError('failed')
}

export interface PdfPage {
  /** The page's size in CSS pixels at a scale of 1. */
  size: { width: number; height: number }
  /** Draws the page into `canvas` at `scale` css pixels per point, with `ratio` device pixels per css pixel. */
  render(canvas: HTMLCanvasElement, scale: number, ratio: number): { done: Promise<void>; cancel(): void }
  release(): void
}

export interface PdfDocument {
  pages: number
  page(number: number): Promise<PdfPage>
  destroy(): Promise<void>
}

/** Where `apps/web` serves the data PDF.js reads on demand (character maps, standard fonts, decoders, colour profiles). */
const DATA = '/pdfjs/'

/** What the first request brings: the start of the file (all of it when the server sent no range) and its size. */
interface Start {
  first: Uint8Array
  total: number
  whole: boolean
}

/** The first request is a range from the start of the file. It tells at once whether the file may be read, what it is and how big it is; nothing else is asked before it passes. */
const FIRST_RANGE = 64 * 1024

async function readStart(src: string, signal: AbortSignal): Promise<Start> {
  let response: Response
  try {
    response = await fetch(src, { credentials: 'same-origin', headers: { Range: `bytes=0-${String(FIRST_RANGE - 1)}`, 'X-Penfii-Client': '1' }, signal })
  } catch (error) {
    if (signal.aborted) throw error
    throw new PdfLoadError('failed')
  }
  // An empty file answers 416 to a range: it is not a PDF.
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined)
    throw new PdfLoadError(failureOfStatus(response.status))
  }
  // Only what the server recognised from the file's own bytes as a PDF is drawn.
  if (!(response.headers.get('Content-Type') ?? '').toLowerCase().startsWith('application/pdf')) {
    void response.body?.cancel().catch(() => undefined)
    throw new PdfLoadError('failed')
  }
  let first: Uint8Array
  try {
    first = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    if (signal.aborted) throw error
    throw new PdfLoadError('failed')
  }
  const whole = response.status !== 206
  const total = whole ? first.length : Number(/\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')?.[1] ?? '')
  if (!Number.isFinite(total) || total < first.length || total === 0) throw new PdfLoadError('failed')
  return { first, total, whole }
}

function wrapPage(page: PDFPageProxy): PdfPage {
  const natural = page.getViewport({ scale: 1 })
  return {
    size: { width: natural.width, height: natural.height },
    render(canvas, scale, ratio) {
      const viewport = page.getViewport({ scale: scale * ratio })
      canvas.width = Math.max(1, Math.floor(viewport.width))
      canvas.height = Math.max(1, Math.floor(viewport.height))
      canvas.style.width = `${String(viewport.width / ratio)}px`
      canvas.style.height = `${String(viewport.height / ratio)}px`
      const task: RenderTask = page.render({ canvas, viewport })
      return { done: task.promise.catch((error: unknown) => { throw classify(error) }), cancel: () => task.cancel() }
    },
    release: () => page.cleanup(),
  }
}

/**
 * Opens the PDF at `src`. `onProgress` reports the bytes read and the size of the file. `onLost` is told, once, when a later read is
 * refused or fails: what was drawn must then go. Aborting `signal` stops everything.
 */
export async function openPdf(
  src: string,
  options: { signal: AbortSignal; onProgress: (loaded: number, total: number | null) => void; onLost: (failure: PdfFailure) => void },
): Promise<PdfDocument> {
  const { signal, onProgress, onLost } = options
  const start = await readStart(src, signal)
  signal.throwIfAborted()
  onProgress(start.first.length, start.total)
  const [pdfjs, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]).catch(() => {
    throw new PdfLoadError('module')
  })
  signal.throwIfAborted()
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default

  let lostWith: PdfFailure | null = null
  let opening: ((error: PdfLoadError) => void) | null = null
  const lose = (failure: PdfFailure) => {
    if (lostWith !== null || signal.aborted) return
    lostWith = failure
    if (opening) opening(new PdfLoadError(failure))
    else onLost(failure)
  }
  let loaded = start.first.length
  const read = async (begin: number, end: number): Promise<Uint8Array> => {
    let response: Response
    try {
      response = await fetch(src, { credentials: 'same-origin', headers: { Range: `bytes=${String(begin)}-${String(end - 1)}`, 'X-Penfii-Client': '1' }, signal })
    } catch (error) {
      if (signal.aborted) throw error
      throw new PdfLoadError('failed')
    }
    if (response.status !== 206) {
      void response.body?.cancel().catch(() => undefined)
      throw new PdfLoadError(response.ok ? 'failed' : failureOfStatus(response.status))
    }
    try {
      return new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      if (signal.aborted) throw error
      throw new PdfLoadError('failed')
    }
  }
  class Ranges extends pdfjs.PDFDataRangeTransport {
    override requestDataRange(begin: number, end: number): void {
      read(begin, Math.min(end, start.total)).then(
        (chunk) => {
          loaded += chunk.length
          onProgress(Math.min(loaded, start.total), start.total)
          this.onDataRange(begin, chunk)
        },
        (error: unknown) => {
          if (!signal.aborted) lose(classify(error).failure)
        },
      )
    }
  }

  const common = {
    // The page's content security policy allows no inline script; the worker reads its data from this origin only.
    enableXfa: false,
    cMapUrl: `${DATA}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${DATA}standard_fonts/`,
    wasmUrl: `${DATA}wasm/`,
    iccUrl: `${DATA}iccs/`,
    maxImageSize: 16 * 1024 * 1024,
    canvasMaxAreaInBytes: 64 * 1024 * 1024,
  }
  // A file is read by range as pages are asked for, never fetched whole in the background: what is not near the view is not read,
  // and a file that stops being readable stops being shown at the next page that needs it.
  const task = start.whole
    ? pdfjs.getDocument({ ...common, data: start.first })
    : pdfjs.getDocument({ ...common, range: new Ranges(start.total, start.first), rangeChunkSize: 256 * 1024, disableAutoFetch: true, disableStream: true })
  const stop = () => void task.destroy()
  signal.addEventListener('abort', stop, { once: true })
  let document: PDFDocumentProxy
  try {
    const refused = new Promise<never>((_resolve, reject) => { opening = reject })
    refused.catch(() => undefined)
    document = await Promise.race([task.promise, refused])
  } catch (error) {
    signal.removeEventListener('abort', stop)
    void task.destroy()
    if (signal.aborted) throw error
    throw classify(error)
  } finally {
    opening = null
  }
  signal.removeEventListener('abort', stop)
  if (signal.aborted) {
    void task.destroy()
    signal.throwIfAborted()
  }
  // A read that was refused while the first page was still being asked for.
  if (lostWith !== null) {
    void task.destroy()
    throw new PdfLoadError(lostWith)
  }
  return {
    pages: document.numPages,
    page: async (number) => {
      try {
        return wrapPage(await document.getPage(number))
      } catch (error) {
        throw classify(error)
      }
    },
    destroy: () => task.destroy(),
  }
}
