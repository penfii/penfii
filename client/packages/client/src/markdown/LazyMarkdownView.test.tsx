import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

// The renderer's chunk cannot be fetched at first, as for a body written with no connection; a later try succeeds.
const importer = vi.hoisted(() => ({ fails: 0, calls: 0 }))
vi.mock('./importMarkdownView', () => ({
  importMarkdownView: () => {
    importer.calls += 1
    if (importer.calls <= importer.fails) return Promise.reject(new TypeError('error loading dynamically imported module'))
    return Promise.resolve({ MarkdownView: ({ source }: { source: string }) => <div data-testid="drawn">{source}</div> })
  },
}))

afterEach(() => {
  cleanup()
  vi.resetModules()
  importer.calls = 0
})

const settle = () => act(async () => { await Promise.resolve() })

async function load() {
  const [view, providers, status] = await Promise.all([import('./LazyMarkdownView'), import('../test/renderWithProviders'), import('../realtime/connectionStatus')])
  return { ...view, ...providers, ...status }
}

it('shows the text as typed after a failed fetch, and draws it when the connection is back, without a reload', async () => {
  importer.fails = 1
  const { LazyMarkdownView, renderWithProviders, watchConnection } = await load()
  const stop = watchConnection()
  renderWithProviders(<LazyMarkdownView source="see [the page](https://example.test/a)" context="conversation" />)
  await settle()
  expect(screen.getByText('see the page')).toBeTruthy()
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  importer.fails = 2
  await act(async () => { window.dispatchEvent(new Event('offline')) })
  await settle()
  expect(screen.queryByTestId('drawn')).toBeNull()
  online.mockRestore()
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await settle()
  expect(screen.getByTestId('drawn')).toBeTruthy()
  stop()
})

it('asks again when a body is shown again', async () => {
  importer.fails = 1
  const { LazyMarkdownView, renderWithProviders } = await load()
  renderWithProviders(<LazyMarkdownView source="first" context="conversation" />)
  await settle()
  expect(screen.queryByTestId('drawn')).toBeNull()
  cleanup()
  renderWithProviders(<LazyMarkdownView source="second" context="conversation" />)
  await settle()
  expect(screen.getByTestId('drawn').textContent).toBe('second')
})
