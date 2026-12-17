import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { lazy, Suspense, type ComponentType } from 'react'
import { createBrowserRouter, MemoryRouter, Outlet, RouterProvider, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { MarkdownView } from '../../markdown/MarkdownView'
import { RichTextEnvProvider } from './RichTextEnvProvider'

type Item = { kind: string; id: string }
// The answer to a read of the Ticket: a test that holds it keeps the chip unresolved for as long as it wants (PFI-141).
const reads = vi.hoisted(() => ({ hold: null as Promise<void> | null }))
vi.mock('../../api', () => ({
  api: {
    resolveReferences: async (_workspace: string, items: Item[]) => {
      if (reads.hold) await reads.hold
      return items.map((item) => ({ ...item, available: true, title: 'Fix login', projectId: 'p1' }))
    },
    me: () => Promise.resolve({ id: 'reader' }),
  },
}))
vi.mock('../identity/useSession', () => ({ useSession: () => ({ data: { id: 'reader' } }) }))

const O = window.location.origin
const ID = '0e2d9208-6bef-4f4a-8bb3-d6654757005d'
const PLAIN = `${O}/w/w1/projects/p1/work?panel=ticket:${ID}`

function Where() {
  const location = useLocation()
  return <output data-testid="where">{location.pathname + location.search}</output>
}

function page(path: string, source = `[x](penfii:ticket/${ID})`, workspaceId = 'w1') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <MemoryRouter initialEntries={[path]}>
          <RichTextEnvProvider workspaceId={workspaceId} space={undefined}>
            <MarkdownView source={source} context="conversation" />
            <Where />
          </RichTextEnvProvider>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  )
}

afterEach(() => { cleanup(); reads.hold = null })

const OPEN = `/w/w1/projects/p1/work?panel=ticket:${ID}`

describe('a Ticket chip', () => {
  it('opens the Ticket over a channel and keeps the conversation page', async () => {
    page('/w/w1/c/c1?m=3')
    fireEvent.click(await screen.findByRole('link', { name: /Fix login/ }))
    expect(screen.getByTestId('where').textContent).toBe(`/w/w1/c/c1?m=3&panel=ticket%3A${ID}`)
  })
  it('opens over a thread without closing it', async () => {
    page('/w/w1/projects/p1/chat/c1/t/r1')
    fireEvent.click(await screen.findByRole('link', { name: /Fix login/ }))
    expect(screen.getByTestId('where').textContent).toBe(`/w/w1/projects/p1/chat/c1/t/r1?panel=ticket%3A${ID}`)
  })
  it('moves to the Project from a page that is not a conversation, as before', async () => {
    page('/w/w1/docs')
    fireEvent.click(await screen.findByRole('link', { name: /Fix login/ }))
    expect(screen.getByTestId('where').textContent).toBe(OPEN)
  })
  it('leaves a modified click to the browser and keeps the Project address as href', async () => {
    page('/w/w1/c/c1')
    const link = await screen.findByRole('link', { name: /Fix login/ })
    expect(link.getAttribute('href')).toBe(OPEN)
    // jsdom cannot follow a link: stop it after React has run the click.
    const stop = (event: Event) => event.preventDefault()
    document.addEventListener('click', stop)
    fireEvent.click(link, { ctrlKey: true })
    document.removeEventListener('click', stop)
    expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c1')
  })
  it('a pasted address stays an ordinary link (CONTRACT 2.2 rule 5): no chip, the click is not taken over', async () => {
    page('/w/w1/c/c1', PLAIN)
    const link = await screen.findByRole('link')
    expect(link.className).not.toContain('link-chip')
    fireEvent.click(link)
    expect(screen.getByTestId('where').textContent).toBe(OPEN)
  })
})

describe('a Ticket chip pressed before its title has been read (PFI-141)', () => {
  /** Holds the read; the returned function lets it finish. */
  function holdRead() {
    let release = () => undefined as void
    reads.hold = new Promise<void>((resolve) => { release = resolve })
    return async () => { await act(async () => { release(); await reads.hold; await new Promise((resolve) => setTimeout(resolve, 60)) }) }
  }
  const chip = async () => (await screen.findByRole('link', { name: /Checking|확인 중/ })) as HTMLAnchorElement

  it('is a link from the first moment: it takes the focus, and its press opens the Ticket once, when the title is in', async () => {
    const finish = holdRead()
    page('/w/w1/c/c1?m=3')
    const placeholder = await chip()
    expect(placeholder.getAttribute('aria-busy')).toBe('true')
    placeholder.focus()
    expect(document.activeElement).toBe(placeholder)
    fireEvent.click(placeholder)
    expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c1?m=3')
    await finish()
    expect(screen.getByTestId('where').textContent).toBe(`/w/w1/c/c1?m=3&panel=ticket%3A${ID}`)
    // The same element went on to be the resolved chip, so the focus did not move.
    const resolved = screen.getByRole('link', { name: /Fix login/ })
    expect(resolved).toBe(placeholder)
    expect(document.activeElement).toBe(resolved)
  })

  it('takes Enter as well, and a second press while waiting does not open it twice', async () => {
    const finish = holdRead()
    page('/w/w1/c/c1')
    const placeholder = await chip()
    fireEvent.keyDown(placeholder, { key: 'Enter' })
    fireEvent.click(placeholder)
    await finish()
    expect(screen.getByTestId('where').textContent).toBe(`/w/w1/c/c1?panel=ticket%3A${ID}`)
  })

  it('drops the press when Escape comes first', async () => {
    const finish = holdRead()
    page('/w/w1/c/c1')
    const placeholder = await chip()
    fireEvent.click(placeholder)
    fireEvent.keyDown(document, { key: 'Escape' })
    await finish()
    expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c1')
  })

  it('drops the press when the reader has gone to another page meanwhile', async () => {
    const finish = holdRead()
    page('/w/w1/c/c1', `[x](penfii:ticket/${ID}) [go](/w/w1/c/c2)`)
    const placeholder = await chip()
    fireEvent.click(placeholder)
    fireEvent.click(screen.getByRole('link', { name: 'go' }))
    expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c2')
    await finish()
    expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c2')
  })

  it('does not open anything for a modified press, which stays the browser\'s', async () => {
    const finish = holdRead()
    page('/w/w1/c/c1')
    const placeholder = await chip()
    fireEvent.click(placeholder, { ctrlKey: true })
    await finish()
    expect(screen.getByTestId('where').textContent).toBe('/w/w1/c/c1')
  })

  // The router moves on in a transition: while the next page's code is still being fetched, the address already is the next
  // page's but the page on screen (and the router's own location as React hands it out) is still the old one. A press kept for
  // the old page must not be carried out then.
  it('drops the press when the reader has gone to another page whose code is still being fetched', async () => {
    const finish = holdRead()
    let arrive: () => void = () => undefined
    const Next = lazy(() => new Promise<{ default: ComponentType }>((resolve) => { arrive = () => resolve({ default: () => <p>the other channel</p> }) }))
    window.history.replaceState(null, '', '/w/w1/c/c1')
    const router = createBrowserRouter([{
      element: (
        <RichTextEnvProvider workspaceId="w1" space={undefined}>
          <Suspense fallback={<p>loading</p>}><Outlet /></Suspense>
        </RichTextEnvProvider>
      ),
      children: [
        { path: '/w/w1/c/c2', element: <Next /> },
        { path: '*', element: <MarkdownView source={`[x](penfii:ticket/${ID}) [go](/w/w1/c/c2)`} context="conversation" /> },
      ],
    }])
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <RouterProvider router={router} />
        </I18nProvider>
      </QueryClientProvider>,
    )
    const placeholder = await chip()
    fireEvent.click(placeholder)
    fireEvent.click(screen.getByRole('link', { name: 'go' }))
    // The address is the next page's, the page on screen is still the old one: the chip is there and still waiting.
    expect(window.location.pathname).toBe('/w/w1/c/c2')
    expect(placeholder.isConnected).toBe(true)
    expect(screen.queryByText('the other channel')).toBeNull()
    await finish()
    expect(window.location.pathname + window.location.search).toBe('/w/w1/c/c2')
    await act(async () => { arrive(); await new Promise((resolve) => setTimeout(resolve, 60)) })
    expect(screen.getByText('the other channel')).toBeTruthy()
    expect(window.location.pathname + window.location.search).toBe('/w/w1/c/c2')
    router.dispose()
  })
})
