import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { ACCESS_CHANGED } from '../attention/accessChanged'
import { closeMediaViewer, MediaViewerHost, openMediaViewer } from './mediaViewer'

const fetched = vi.fn<typeof fetch>()
beforeEach(() => vi.stubGlobal('fetch', fetched))
afterEach(() => {
  act(() => closeMediaViewer())
  cleanup()
  fetched.mockReset()
  vi.unstubAllGlobals()
})

async function open() {
  render(<I18nProvider><p>ready</p><MediaViewerHost /></I18nProvider>)
  await screen.findByText('ready')
  await act(async () => openMediaViewer([{ kind: 'image', src: '/v1/attachments/a/content', name: 'plan.png' }]))
  await screen.findByRole('dialog')
}
const rightsChanged = () => act(async () => { window.dispatchEvent(new Event(ACCESS_CHANGED)) })

describe('the file viewer when the person\'s rights change (PFI-241)', () => {
  it.each([401, 403, 404])('asks for the open file and closes on %i', async (status) => {
    await open()
    fetched.mockResolvedValue(new Response(null, { status }))
    await rightsChanged()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(fetched).toHaveBeenCalledWith('/v1/attachments/a/content', expect.objectContaining({ headers: { Range: 'bytes=0-0' }, cache: 'no-store' }))
  })

  it.each([[206], [500]])('stays open on %i', async (status) => {
    await open()
    fetched.mockResolvedValue(new Response('x', { status }))
    await rightsChanged()
    expect(fetched).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('stays open when the server is not reached', async () => {
    await open()
    fetched.mockRejectedValue(new TypeError('offline'))
    await rightsChanged()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
})
