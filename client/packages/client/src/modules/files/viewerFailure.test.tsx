import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// PFI-243 B: a PDF viewer whose file did not load must neither blank the app nor call the PDF broken.
const broken = vi.hoisted(() => ({ viewer: true }))
vi.mock('./pdf/PdfViewer', async (original) => {
  const actual = await original<typeof import('./pdf/PdfViewer')>()
  return {
    PdfViewer: (props: { src: string; name: string }) => {
      if (broken.viewer) throw new Error('chunk did not load')
      return <actual.PdfViewer {...props} />
    },
  }
})
vi.mock('./pdf/pdfEngine', () => {
  throw new TypeError('Failed to fetch dynamically imported module')
})

import { MediaViewerHost, closeMediaViewer, openMediaViewer } from './mediaViewer'
import { renderWithProviders } from '../../test/renderWithProviders'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  act(() => closeMediaViewer())
  cleanup()
  vi.restoreAllMocks()
})

function open() {
  renderWithProviders(<><p>the page</p><MediaViewerHost /></>)
  act(() => openMediaViewer([{ kind: 'pdf', src: '/v1/attachments/a/content', name: 'a.pdf' }]))
}

describe('the PDF viewer when its code does not load', () => {
  it('keeps the page and the dialog with its close button', async () => {
    broken.viewer = true
    open()
    const alert = await screen.findByRole('alert')
    expect(alert.closest('[role="dialog"]')).not.toBeNull()
    expect(screen.getByText('the page')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says the screen failed, not the file, when the PDF engine does not load', async () => {
    broken.viewer = false
    open()
    expect((await screen.findByRole('alert')).textContent).toContain('This screen could not be shown')
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
  })
})
