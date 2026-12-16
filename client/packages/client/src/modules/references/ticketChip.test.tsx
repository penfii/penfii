import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { MarkdownView } from '../../markdown/MarkdownView'
import { RichTextEnvProvider } from './RichTextEnvProvider'

vi.mock('../../api', () => ({
  api: {
    resolveReferences: (_workspace: string, items: Array<{ kind: string; id: string }>) => Promise.resolve(items.map((item) => ({ ...item, available: true, title: 'Fix login', projectId: 'p1' }))),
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

afterEach(cleanup)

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
