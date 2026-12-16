import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(),
  listWorkspaces: vi.fn(),
  getInbox: vi.fn(),
  me: vi.fn(),
  getNotificationPreferences: vi.fn(),
  listDrafts: vi.fn(),
}))
vi.mock('../api', () => ({ api }))
vi.mock('./create', () => ({ useCreate: () => () => undefined, CreateProvider: ({ children }: { children: unknown }) => children }))
vi.mock('./ContextSidebar', () => ({ ContextSidebar: () => <aside>context list</aside> }))
vi.mock('../modules/attention/useUserSocket', () => ({ useUserSocket: () => undefined }))
vi.mock('../modules/attention/CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('../modules/help/ShortcutHelp', () => ({ ShortcutHelpProvider: ({ children }: { children: unknown }) => children }))
vi.mock('./DetailPanel', () => ({ DetailPanel: () => <Typed label="detail draft" /> }))

import { ResponsiveShell } from './ResponsiveShell'
import { renderWithProviders } from '../test/renderWithProviders'

const mounts = { page: 0, detail: 0 }

/** A form with text the person has typed and not saved: it lives only in this component's state. */
function Typed({ label }: { label: string }) {
  const [text, setText] = useState('')
  const kind = label === 'detail draft' ? 'detail' : 'page'
  useEffect(() => {
    mounts[kind] += 1
  }, [kind])
  return <input aria-label={label} value={text} onChange={(event) => setText(event.target.value)} />
}

/** A window whose width can change under a mounted tree, with the `change` event a browser sends. */
function resizableWindow(initial: number) {
  let width = initial
  const lists = new Set<{ query: string; listeners: Set<() => void> }>()
  const matches = (query: string) => {
    const max = /\(max-width:\s*(\d+)px\)/.exec(query)
    return max ? width <= Number(max[1]) : false
  }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const entry = { query, listeners: new Set<() => void>() }
      lists.add(entry)
      return {
        get matches() { return matches(query) },
        media: query,
        addEventListener: (_type: string, listener: () => void) => entry.listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => entry.listeners.delete(listener),
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
        onchange: null,
      }
    },
  })
  return (next: number) => {
    width = next
    act(() => lists.forEach((entry) => entry.listeners.forEach((listener) => listener())))
  }
}

beforeEach(() => {
  mounts.page = 0
  mounts.detail = 0
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'Acme', role: 'OWNER' }])
  api.getInbox.mockResolvedValue({ items: [], nextCursor: null, unreadCount: 0, unreadCapped: false })
  api.me.mockResolvedValue({ id: 'u1', displayName: 'Bob', email: 'bob@example.com', hasAvatar: false, statusEmoji: '', statusText: '', statusClearAt: '', jobTitle: '', timeZone: '' })
  api.getNotificationPreferences.mockResolvedValue({ level: 'ALL', dnd: { enabled: false, snoozeUntil: null }, external: {}, version: 1 })
  api.listDrafts.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'matchMedia')
})

function mount() {
  return renderWithProviders(
    <ResponsiveShell section="projects"><Typed label="page draft" /></ResponsiveShell>,
    { route: '/w/w/projects/p1/work', path: '/w/:workspaceId/projects/:projectId/*' },
  )
}

describe('the shell across the phone width', () => {
  it('keeps the page and the Detail Panel mounted, and what was typed in them, when the window is resized across 640px', async () => {
    const resize = resizableWindow(1280)
    mount()
    const page = (await screen.findByLabelText('page draft')) as HTMLInputElement
    const detail = (await screen.findByLabelText('detail draft')) as HTMLInputElement
    fireEvent.change(page, { target: { value: 'half a paragraph' } })
    fireEvent.change(detail, { target: { value: 'half a description' } })

    resize(390)
    expect(await screen.findByRole('button', { name: /^Back to / })).toBeTruthy()
    expect((screen.getByLabelText('page draft') as HTMLInputElement).value).toBe('half a paragraph')
    expect((screen.getByLabelText('detail draft') as HTMLInputElement).value).toBe('half a description')

    resize(1280)
    expect(screen.queryByRole('button', { name: /^Back to / })).toBeNull()
    expect((screen.getByLabelText('page draft') as HTMLInputElement).value).toBe('half a paragraph')
    expect((screen.getByLabelText('detail draft') as HTMLInputElement).value).toBe('half a description')
    // Each was mounted once, however often the frame changed.
    expect(mounts).toEqual({ page: 1, detail: 1 })
  })

  it('puts the page where the active frame expects it', async () => {
    const resize = resizableWindow(1280)
    const { container } = mount()
    await screen.findByLabelText('page draft')
    expect(container.querySelector('.product-shell > .product-main')).not.toBeNull()
    resize(390)
    await screen.findByRole('button', { name: /^Back to / })
    expect(container.querySelector('.mobile-main > .product-main')).not.toBeNull()
    expect(container.querySelector('.product-shell')).toBeNull()
  })
})

// X2-03: a keyboard user reaches the page's work without going through the rail and the side list first.
describe('the skip link', () => {
  it('is the first thing Tab reaches, and takes the focus to the page on desktop and on a phone', async () => {
    const resize = resizableWindow(1280)
    const { container } = mount()
    await screen.findByLabelText('page draft')
    const focusable = container.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')
    const skip = screen.getByRole('link', { name: 'Skip to main content' })
    expect(focusable[0]).toBe(skip)
    fireEvent.click(skip)
    expect(container.querySelector('.product-main')!.contains(document.activeElement)).toBe(true)
    resize(390)
    await screen.findByRole('button', { name: /^Back to / })
    fireEvent.click(screen.getByRole('link', { name: 'Skip to main content' }))
    expect(container.querySelector('.mobile-main')!.contains(document.activeElement)).toBe(true)
  })
})

// The a11y pass (axe, Chromium): the desktop frame had no main landmark and the skip link pointed at nothing. A real <main>, not a
// div with a role: a <header> inside a role=main div is a banner nested in a landmark (landmark-banner-is-top-level).
describe('the main landmark', () => {
  it('is one <main> on desktop and on a phone, and is what the skip link\'s address names', async () => {
    const resize = resizableWindow(1280)
    const { container } = mount()
    await screen.findByLabelText('page draft')
    const mains = () => container.querySelectorAll('main, [role="main"]')
    expect(mains()).toHaveLength(1)
    expect(mains()[0]).toBe(container.querySelector('.product-main'))
    expect(mains()[0]!.tagName).toBe('MAIN')
    expect(document.getElementById('main')).toBe(mains()[0])
    expect(screen.getByRole('link', { name: 'Skip to main content' }).getAttribute('href')).toBe('#main')
    resize(390)
    await screen.findByRole('button', { name: /^Back to / })
    // The phone frame hosts the page: its wrapper is not a second main.
    expect(mains()).toHaveLength(1)
    expect(mains()[0]).toBe(container.querySelector('.product-main'))
    expect(container.querySelector('.mobile-main')!.tagName).toBe('DIV')
    expect(document.getElementById('main')).toBe(mains()[0])
    resize(1280)
    await screen.findByLabelText('page draft')
    expect(mains()).toHaveLength(1)
    expect(mains()[0]).toBe(container.querySelector('.product-main'))
  })
})

describe('the profile menu of the rail', () => {
  it('opens as a fixed panel where the rail stacks, keeps its items clickable, and closes on Escape and outside presses', async () => {
    resizableWindow(820)
    const { container } = mount()
    const button = await screen.findByRole('button', { name: 'Bob' })
    fireEvent.click(button)
    const status = await screen.findByRole('menuitem', { name: 'Set a status' })
    const panel = status.closest<HTMLElement>('.popover-panel')!
    expect(panel.style.position).toBe('fixed')
    // A press on an item is inside the menu: it is not closed before the click lands.
    fireEvent.pointerDown(status)
    expect(screen.getByRole('menuitem', { name: 'About' })).toBeTruthy()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.queryByRole('menuitem', { name: 'Set a status' })).toBeNull()
    expect(document.activeElement).toBe(button)

    fireEvent.click(button)
    await screen.findByRole('menuitem', { name: 'Set a status' })
    fireEvent.pointerDown(container.querySelector('.product-main')!)
    expect(screen.queryByRole('menuitem', { name: 'Set a status' })).toBeNull()
  })
})
