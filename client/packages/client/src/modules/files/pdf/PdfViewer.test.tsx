import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../../i18n/I18nProvider'

const engine = vi.hoisted(() => ({ openPdf: vi.fn() }))
vi.mock('./pdfEngine', async () => {
  class PdfLoadError extends Error {
    failure: string
    constructor(failure: string) {
      super(failure)
      this.failure = failure
    }
  }
  return { ...engine, PdfLoadError }
})
const { PdfLoadError } = (await import('./pdfEngine')) as unknown as { PdfLoadError: new (failure: string) => Error }

import { PdfViewer } from './PdfViewer'

type Fake = { drawn: number[]; released: number[]; cancelled: number[]; destroyed: boolean; signal: AbortSignal | null }
let fake: Fake
let failPage: ((number: number) => unknown) | null

function document(pages: number) {
  return {
    pages,
    page: vi.fn(async (number: number) => {
      const error = failPage?.(number)
      if (error) throw error
      return {
        size: { width: 600, height: 800 },
        render: (canvas: HTMLCanvasElement) => {
          canvas.width = 10
          fake.drawn.push(number)
          return { done: Promise.resolve(), cancel: () => fake.cancelled.push(number) }
        },
        release: () => fake.released.push(number),
      }
    }),
    destroy: vi.fn(async () => { fake.destroyed = true }),
  }
}

function open(pages = 12, progress?: [number, number | null]) {
  engine.openPdf.mockImplementation(async (_src: string, options: { signal: AbortSignal; onProgress: (loaded: number, total: number | null) => void }) => {
    fake.signal = options.signal
    if (progress) options.onProgress(...progress)
    return document(pages)
  })
}

const mount = () => render(<I18nProvider><PdfViewer src="/v1/attachments/a1/content" name="report.pdf" /></I18nProvider>)
const canvases = () => [...globalThis.document.querySelectorAll('.pdf-page canvas')].map((canvas) => Number(canvas.closest('.pdf-page')?.getAttribute('data-page')))
const toolbar = () => screen.getByRole('toolbar')
const scrollTo = (top: number) => {
  const scroller = globalThis.document.querySelector<HTMLElement>('.pdf-scroll')!
  scroller.scrollTop = top
  fireEvent.scroll(scroller)
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  fake = { drawn: [], released: [], cancelled: [], destroyed: false, signal: null }
  failPage = null
  engine.openPdf.mockReset()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  // The part of the catalog the viewer draws is fetched like the app does.
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function ready() {
  await screen.findByRole('toolbar')
  await waitFor(() => expect(canvases().length).toBeGreaterThan(0))
}

describe('the PDF viewer', () => {
  it('says it is loading, with the percentage only when the size is known', async () => {
    engine.openPdf.mockImplementation(async (_src: string, options: { onProgress: (loaded: number, total: number | null) => void }) => {
      options.onProgress(10, null)
      return new Promise(() => undefined)
    })
    mount()
    const status = await screen.findByRole('status')
    await waitFor(() => expect(status.textContent).toBe('Opening the PDF…'))
    expect(status.getAttribute('aria-live')).toBe('polite')
    cleanup()
    engine.openPdf.mockImplementation(async (_src: string, options: { onProgress: (loaded: number, total: number | null) => void }) => {
      options.onProgress(250, 1000)
      return new Promise(() => undefined)
    })
    mount()
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Opening the PDF… 25%'))
  })

  it('draws the first page first, keeps a page of buffer, and starts on the page with page fit on a desktop', async () => {
    open(12)
    mount()
    await ready()
    // The first page and the page next to it are in the view; the third is the buffer; the rest are not drawn.
    expect(canvases()).toEqual([1, 2, 3])
    expect(screen.getByRole('button', { name: 'Fit page' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Fit width' }).getAttribute('aria-pressed')).toBe('false')
    expect((screen.getByRole('textbox', { name: 'Page number' }) as HTMLInputElement).value).toBe('1')
    expect(screen.getByRole('button', { name: 'Previous page' }).hasAttribute('disabled')).toBe(true)
  })

  it('releases the canvases of pages that scroll away and draws the ones that come near', async () => {
    open(40)
    mount()
    await ready()
    const frame = globalThis.document.querySelector<HTMLElement>('.pdf-page')!
    const pitch = Number.parseFloat(frame.style.height) + 12
    act(() => scrollTo(pitch * 20))
    await waitFor(() => expect(canvases()).toContain(21))
    expect(canvases()).not.toContain(1)
    expect(canvases().length).toBeLessThanOrEqual(5)
    expect(fake.released).toContain(1)
    expect(fake.cancelled.length + fake.released.length).toBeGreaterThan(0)
  })

  it('goes to a page, stays in range and has disabled buttons at both ends', async () => {
    open(12)
    mount()
    await ready()
    const input = screen.getByRole('textbox', { name: 'Page number' }) as HTMLInputElement
    fireEvent.change(input, { target: { value: '5' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(input.value).toBe('5'))
    fireEvent.change(input, { target: { value: '99' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(input.value).toBe('12'))
    expect(screen.getByRole('button', { name: 'Next page' }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(input.value).toBe('1'))
    expect(screen.getByRole('button', { name: 'Previous page' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(input.value).toBe('2'))
    // Only digits can be typed.
    fireEvent.change(input, { target: { value: 'a7b' } })
    expect(input.value).toBe('7')
  })

  it('cancels an uncommitted page number with Escape, once, and leaves the page where it was', async () => {
    open(12)
    mount()
    await ready()
    const input = screen.getByRole('textbox', { name: 'Page number' }) as HTMLInputElement
    input.focus()
    fireEvent.change(input, { target: { value: '9' } })
    expect(input.getAttribute('data-page-editing')).toBe('true')
    const closed = vi.fn()
    globalThis.document.addEventListener('keydown', closed)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe('1')
    expect(input.hasAttribute('data-page-editing')).toBe(false)
    // The edit took the key: nothing above it saw an Escape to close with.
    expect(closed).not.toHaveBeenCalled()
    globalThis.document.removeEventListener('keydown', closed)
  })

  it('zooms within limits, keeps the page and switches between the two fits', async () => {
    open(12)
    mount()
    await ready()
    const input = screen.getByRole('textbox', { name: 'Page number' }) as HTMLInputElement
    fireEvent.change(input, { target: { value: '4' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(input.value).toBe('4'))
    const before = within(toolbar()).getByText(/%$/).textContent
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(within(toolbar()).getByText(/%$/).textContent).not.toBe(before)
    expect(input.value).toBe('4')
    expect(screen.getByRole('button', { name: 'Fit page' }).getAttribute('aria-pressed')).toBe('false')
    for (let step = 0; step < 20; step += 1) fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByRole('button', { name: 'Zoom in' }).hasAttribute('disabled')).toBe(true)
    for (let step = 0; step < 40; step += 1) fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(screen.getByRole('button', { name: 'Zoom out' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Zoom in' }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Fit width' }))
    expect(screen.getByRole('button', { name: 'Fit width' }).getAttribute('aria-pressed')).toBe('true')
    expect(input.value).toBe('4')
  })

  it('shows a polite status while a page is being drawn and none once it is', async () => {
    const finish: Array<() => void> = []
    engine.openPdf.mockImplementation(async () => ({
      ...document(8),
      page: async () => ({
        size: { width: 600, height: 800 },
        render: () => ({ done: new Promise<void>((resolve) => { finish.push(resolve) }), cancel: () => undefined }),
        release: () => undefined,
      }),
    }))
    mount()
    await screen.findByRole('toolbar')
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Drawing page 1…'))
    await act(async () => { for (const done of finish) done() })
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(''))
  })

  it('closing stops what is being read and frees the document', async () => {
    open(12)
    const view = mount()
    await ready()
    expect(fake.signal?.aborted).toBe(false)
    view.unmount()
    expect(fake.signal?.aborted).toBe(true)
    await waitFor(() => expect(fake.destroyed).toBe(true))
  })
})

describe('what the viewer does when the file cannot be shown', () => {
  it('a file that may not be read, or is gone, shows nothing of it and offers no download', async () => {
    engine.openPdf.mockRejectedValue(new PdfLoadError('gone'))
    mount()
    expect((await screen.findByRole('alert')).textContent).toMatch(/can no longer be opened/)
    expect(screen.queryByRole('link', { name: /Download/ })).toBeNull()
    expect(screen.queryByRole('toolbar')).toBeNull()
    expect(globalThis.document.querySelectorAll('.pdf-page')).toHaveLength(0)
  })

  it('access taken away while reading drops the pages that were drawn', async () => {
    open(12)
    mount()
    await ready()
    expect(canvases().length).toBeGreaterThan(0)
    failPage = () => new PdfLoadError('gone')
    const frame = globalThis.document.querySelector<HTMLElement>('.pdf-page')!
    act(() => scrollTo((Number.parseFloat(frame.style.height) + 12) * 8))
    expect((await screen.findByRole('alert')).textContent).toMatch(/can no longer be opened/)
    expect(globalThis.document.querySelectorAll('.pdf-page')).toHaveLength(0)
    expect(screen.queryByRole('link', { name: /Download/ })).toBeNull()
  })

  it('a password-protected file and a failure both offer the original through the attachment route', async () => {
    engine.openPdf.mockRejectedValue(new PdfLoadError('password'))
    mount()
    expect((await screen.findByRole('alert')).textContent).toMatch(/password/)
    expect(screen.getByRole('link', { name: 'Download: report.pdf' }).getAttribute('href')).toBe('/v1/attachments/a1/content')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    cleanup()
    engine.openPdf.mockRejectedValue(new PdfLoadError('failed'))
    mount()
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not show this PDF/)
    expect(screen.getByRole('link', { name: 'Download: report.pdf' }).getAttribute('href')).toBe('/v1/attachments/a1/content')
  })

  it('tries again from the start', async () => {
    engine.openPdf.mockRejectedValueOnce(new PdfLoadError('failed'))
    open(3)
    engine.openPdf.mockRejectedValueOnce(new PdfLoadError('failed'))
    mount()
    await screen.findByRole('alert')
    open(3)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByRole('toolbar')
    expect(engine.openPdf).toHaveBeenCalledTimes(2)
  })

  it('an error that is not one of ours is a failure with the original offered', async () => {
    engine.openPdf.mockRejectedValue(new Error('chunk failed to load'))
    mount()
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not show this PDF/)
  })
})
