import { vi } from 'vitest'

export type SentRead = { url: string; signal: AbortSignal; answer: (body: unknown) => void }

/**
 * A network that answers when the test says, and fails the way `fetch` does when it is aborted: for checks, through the
 * real api client, of which request a signal reaches. The test stubs `fetch` with `vi.stubGlobal` first.
 */
export function heldNetwork(): SentRead[] {
  const sent: SentRead[] = []
  vi.mocked(fetch).mockImplementation((url, init) => new Promise<Response>((resolve, reject) => {
    const signal = init!.signal!
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    sent.push({ url: String(url), signal, answer: (body) => resolve(new Response(JSON.stringify(body), { status: 200 })) })
  }))
  return sent
}
