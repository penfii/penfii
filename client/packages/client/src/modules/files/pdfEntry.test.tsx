import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'

const engine = vi.hoisted(() => ({ openPdf: vi.fn() }))
vi.mock('./pdf/pdfEngine', () => ({ ...engine, PdfLoadError: class extends Error {} }))

import { AttachmentList } from './AttachmentList'
import { MediaViewerHost, closeMediaViewer, openMediaViewer } from './mediaViewer'

const page = { size: { width: 600, height: 800 }, render: () => ({ done: Promise.resolve(), cancel: () => undefined }), release: () => undefined }
const doc = { pages: 3, page: async () => page, destroy: async () => undefined }

const items = [
  { id: 'p1', fileId: 'f1', filename: 'report.pdf', byteSize: 2048, mime: 'application/pdf', state: 'AVAILABLE' as const },
  { id: 'n1', fileId: 'f2', filename: 'notes.txt', byteSize: 10, mime: 'text/plain', state: 'AVAILABLE' as const },
  { id: 'p2', fileId: 'f3', filename: 'gone.pdf', byteSize: 2048, mime: 'application/pdf', state: 'QUARANTINED' as const },
]
const mount = () => render(<I18nProvider><AttachmentList items={items} /><MediaViewerHost /></I18nProvider>)

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  engine.openPdf.mockReset()
  engine.openPdf.mockResolvedValue(doc)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
})
afterEach(() => {
  act(() => closeMediaViewer())
  cleanup()
  vi.unstubAllGlobals()
})

describe('PDF attachments', () => {
  it('opens an available PDF by its name, with a separate download, and leaves other files as they were', async () => {
    mount()
    const open = screen.getByRole('button', { name: 'Preview: report.pdf' })
    expect(open.getAttribute('aria-haspopup')).toBe('dialog')
    expect(screen.getByRole('link', { name: 'Download: report.pdf' }).getAttribute('href')).toBe('/v1/attachments/p1/content')
    // A file that is not a PDF is the plain card; so is a PDF that is not available.
    expect(screen.queryByRole('button', { name: /Preview: notes\.txt/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Preview: gone\.pdf/ })).toBeNull()
    expect(screen.getByRole('link', { name: 'Download: notes.txt' })).toBeTruthy()
    expect(screen.getAllByText('2.0 KB · PDF')).toHaveLength(2)
    fireEvent.click(open)
    const dialog = await screen.findByRole('dialog', { name: 'PDF viewer' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.textContent).toContain('report.pdf')
    await screen.findByRole('toolbar')
    expect(engine.openPdf).toHaveBeenCalledWith('/v1/attachments/p1/content', expect.anything())
    // One download: the toolbar's, not a second one in the title bar.
    expect(dialog.querySelectorAll('a[download]')).toHaveLength(1)
  })

  it('closes with Escape and gives the focus back to the attachment that opened it', async () => {
    mount()
    const open = screen.getByRole('button', { name: 'Preview: report.pdf' })
    open.focus()
    fireEvent.click(open)
    await screen.findByRole('toolbar')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(open)
  })

  it('an Escape typed into the page number cancels the edit first, and the next one closes', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Preview: report.pdf' }))
    await screen.findByRole('toolbar')
    // Everything the opening does (the first pages drawn) is over before the page number is touched.
    await waitFor(() => expect(document.querySelector('.pdf-page canvas')).not.toBeNull())
    const input = screen.getByRole('textbox', { name: 'Page number' }) as HTMLInputElement
    input.focus()
    fireEvent.change(input, { target: { value: '3' } })
    expect(input.dataset.pageEditing).toBe('true')
    // One key, as the browser sends it: from the field, up to the window. The field takes it, so the viewer does not see it.
    fireEvent.keyDown(input, { key: 'Escape', bubbles: true })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(input.value).toBe('1')
    expect(input.dataset.pageEditing).toBeUndefined()
    fireEvent.keyDown(input, { key: 'Escape', bubbles: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a click on the dim background or the close button closes it; the pages do not', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Preview: report.pdf' }))
    await screen.findByRole('toolbar')
    fireEvent.mouseDown(document.querySelector('.pdf-scroll')!)
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does not touch the page behind while it is open, and gives it back', async () => {
    mount()
    document.body.style.overflow = ''
    fireEvent.click(screen.getByRole('button', { name: 'Preview: report.pdf' }))
    await screen.findByRole('toolbar')
    expect(document.body.style.overflow).toBe('hidden')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.body.style.overflow).toBe('')
  })

  it('keeps the arrow keys for scrolling a zoomed page: a PDF is alone in its viewer', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Preview: report.pdf' }))
    await screen.findByRole('toolbar')
    const proceed = fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(proceed).toBe(true)
  })

  it('opens a PDF named by the Markdown of a body the same way, from its link', async () => {
    const { renderReference } = await import('../../markdown/references')
    const host = {
      resolveRef: () => ({ state: 'missing' as const }),
      resolveFile: () => ({ state: 'ok' as const, kind: 'pdf' as const, name: 'plan.pdf', url: '/v1/files/f9/content', mime: 'application/pdf', size: 10 }),
      open: () => false,
    }
    render(<I18nProvider>{renderReference({ kind: 'file', id: 'f9' } as never, 'plan.pdf', host)}<MediaViewerHost /></I18nProvider>)
    const link = screen.getByRole('link', { name: 'plan.pdf' })
    // A new-tab click stays the browser's.
    expect(fireEvent.click(link, { ctrlKey: true })).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(fireEvent.click(link)).toBe(false)
    await screen.findByRole('dialog', { name: 'PDF viewer' })
    expect(await within(screen.getByRole('dialog')).findByRole('link', { name: 'Download: plan.pdf' })).toBeTruthy()
  })

  it('a viewer opened with a PDF is named as such and a failed open still has the way out', async () => {
    engine.openPdf.mockRejectedValue(new Error('boom'))
    mount()
    act(() => openMediaViewer([{ kind: 'pdf', src: '/v1/attachments/p1/content', name: 'report.pdf' }]))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not show this PDF/)
    expect(await within(screen.getByRole('dialog')).findByRole('link', { name: 'Download: report.pdf' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
