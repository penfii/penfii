import { afterEach, describe, expect, it, vi } from 'vitest'
import { PdfLoadError, classify, failureOfStatus, openPdf } from './pdfEngine'

afterEach(() => vi.unstubAllGlobals())

const reply = (status: number, headers: Record<string, string> = {}) => new Response(status === 206 ? 'x' : null, { status, headers })
const failure = async (answer: () => Promise<Response>) => {
  vi.stubGlobal('fetch', vi.fn(answer))
  return openPdf('/v1/attachments/a/content', { signal: new AbortController().signal, onProgress: () => undefined, onLost: () => undefined }).then(
    () => 'opened',
    (error: unknown) => (error instanceof PdfLoadError ? error.failure : 'other'),
  )
}

describe('PDF failures', () => {
  it('treats a refusal, a missing or a removed file as gone, and anything else as a failure to try again', () => {
    for (const status of [401, 403, 404, 410]) expect(failureOfStatus(status)).toBe('gone')
    for (const status of [0, 400, 429, 500, 502, 503]) expect(failureOfStatus(status)).toBe('failed')
  })

  it('names the PDF.js errors by what a person can do about them', () => {
    expect(classify({ name: 'PasswordException' }).failure).toBe('password')
    expect(classify({ name: 'MissingPDFException' }).failure).toBe('gone')
    expect(classify({ name: 'ResponseException', status: 403 }).failure).toBe('gone')
    expect(classify({ name: 'ResponseException', status: 500 }).failure).toBe('failed')
    expect(classify({ name: 'UnexpectedResponseException', status: 404 }).failure).toBe('gone')
    expect(classify({ name: 'InvalidPDFException' }).failure).toBe('failed')
    expect(classify(new Error('boom')).failure).toBe('failed')
    expect(classify(null).failure).toBe('failed')
    const same = new PdfLoadError('gone')
    expect(classify(same)).toBe(same)
  })

  it('asks the server first, and opens nothing for a file that may not be read or is not a PDF', async () => {
    const fetched = vi.fn()
    vi.stubGlobal('fetch', fetched)
    for (const [status, expected] of [[401, 'gone'], [403, 'gone'], [404, 'gone'], [410, 'gone'], [500, 'failed'], [503, 'failed'], [416, 'failed']] as const) {
      fetched.mockResolvedValueOnce(reply(status))
      expect(await failure(async () => reply(status)), String(status)).toBe(expected)
    }
    // The server says it is something else (the detected type is what counts): never drawn.
    expect(await failure(async () => reply(206, { 'Content-Type': 'text/html', 'Content-Range': 'bytes 0-0/10' }))).toBe('failed')
    expect(await failure(async () => reply(206, { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 0-0/10' }))).toBe('failed')
    expect(await failure(async () => reply(200))).toBe('failed')
    // The network is down.
    expect(await failure(() => Promise.reject(new TypeError('network')))).toBe('failed')
  })

  it('sends the first request with the credentials and a range from the start of the file', async () => {
    const fetched = vi.fn(async () => reply(403))
    vi.stubGlobal('fetch', fetched)
    await openPdf('/v1/attachments/a/content', { signal: new AbortController().signal, onProgress: () => undefined, onLost: () => undefined }).catch(() => undefined)
    expect(fetched).toHaveBeenCalledTimes(1)
    const [url, init] = fetched.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/v1/attachments/a/content')
    expect(init.credentials).toBe('same-origin')
    expect((init.headers as Record<string, string>).Range).toBe('bytes=0-65535')
  })

  it('stops at once when it is closed before the answer', async () => {
    const control = new AbortController()
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))))
    const opening = openPdf('/v1/attachments/a/content', { signal: control.signal, onProgress: () => undefined, onLost: () => undefined })
    control.abort()
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
  })
})
