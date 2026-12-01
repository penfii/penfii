import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { DownloadLink } from './DownloadLink'

const answer = (status: number) => ({ ok: status >= 200 && status < 300, status, body: { cancel: vi.fn().mockResolvedValue(undefined) } }) as unknown as Response

function mount() {
  render(<I18nProvider><DownloadLink href="/v1/attachments/a1/content" name="report.pdf" /><NoticeHost /></I18nProvider>)
  return screen.getByRole('link', { name: /report\.pdf/ })
}

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  cleanup()
  dismissNotice()
  vi.restoreAllMocks()
})

describe('DownloadLink', () => {
  it('asks for the first byte, then lets the browser download', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer(206))
    const link = mount()
    const clicks = vi.fn()
    // The second click is the browser's own download: it must not be stopped again.
    link.addEventListener('click', (event) => { clicks(event.defaultPrevented); event.preventDefault() })
    fireEvent.click(link)
    await waitFor(() => expect(clicks).toHaveBeenCalledTimes(2))
    expect(fetched).toHaveBeenCalledWith('/v1/attachments/a1/content', expect.objectContaining({ headers: { Range: 'bytes=0-0' } }))
  })

  it('lets an empty file through (416 to a range) and keeps a modified click for the browser', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer(416))
    const link = mount()
    const clicks = vi.fn()
    link.addEventListener('click', (event) => { clicks(); event.preventDefault() })
    fireEvent.click(link, { ctrlKey: true })
    expect(fetched).not.toHaveBeenCalled()
    fireEvent.click(link)
    await waitFor(() => expect(clicks).toHaveBeenCalledTimes(3))
  })

  it('says so when the store is not answering and offers Try again, which asks again', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(answer(503)).mockResolvedValue(answer(206))
    const link = mount()
    const clicks = vi.fn()
    link.addEventListener('click', () => clicks())
    fireEvent.click(link)
    expect(await screen.findByText(/file store is not answering/)).toBeTruthy()
    expect(clicks).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(clicks).toHaveBeenCalledTimes(2))
  })

  it('reports a network failure and a refusal, and does not start twice while checking', async () => {
    let release: (value: Response) => void = () => undefined
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>((resolve) => { release = resolve }))
    const link = mount()
    fireEvent.click(link)
    fireEvent.click(link)
    expect(fetched).toHaveBeenCalledTimes(1)
    expect(link.getAttribute('aria-busy')).toBe('true')
    release(answer(404))
    expect(await screen.findByText('The download could not start.')).toBeTruthy()
    fetched.mockRejectedValue(new TypeError('offline'))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('The download could not start.')).toBeTruthy()
  })
})
