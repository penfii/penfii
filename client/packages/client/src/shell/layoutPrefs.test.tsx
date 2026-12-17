import { act, cleanup, fireEvent, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { purgeUserStorage } from '../app/userBoundary'
import { SidebarSection } from './nav/SidebarSection'
import { chatFoldKey, navFoldKey, readFolded, resetLayout, useSectionFold } from './layoutPrefs'
import { NAV_WIDTH_KEY, THREAD_WIDTH_KEY, TICKET_WIDTH_KEY } from './paneWidth'
import { useResizableWidth } from './useResizableWidth'
import { renderWithProviders } from '../test/renderWithProviders'

// PFI-155: the fold of a sidebar section and the widths of the panes are the person's layout in this browser, kept per person and
// Workspace, reset from Settings › Display, and put back by Undo.
beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
})
afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('what the person folded', () => {
  it('is kept per section and Workspace, and a section nobody folded is open', () => {
    const docs = navFoldKey('w1', 'project-docs')
    expect(readFolded(docs)).toBe(false)
    const { result } = renderHook(() => useSectionFold(docs))
    expect(result.current[0]).toBe(false)
    act(() => result.current[1](true))
    expect(result.current[0]).toBe(true)
    expect(readFolded(docs)).toBe(true)
    expect(readFolded(navFoldKey('w2', 'project-docs'))).toBe(false)
    expect(readFolded(navFoldKey('w1', 'project-chat'))).toBe(false)
  })

  it('reads the keys the global chat has always written, so a group folded before stays folded', () => {
    localStorage.setItem('penfii.chat.fold.w1:channels', '0')
    expect(readFolded(chatFoldKey('w1:channels'))).toBe(true)
    expect(readFolded(chatFoldKey('w1:dms'))).toBe(false)
  })

  it('goes with the person: signing out or another person signing in clears the folds, and the pane widths stay (device settings)', () => {
    localStorage.setItem(navFoldKey('w1', 'docs'), '0')
    localStorage.setItem(chatFoldKey('w1:channels'), '0')
    localStorage.setItem(NAV_WIDTH_KEY, '300')
    purgeUserStorage()
    expect(readFolded(navFoldKey('w1', 'docs'))).toBe(false)
    expect(readFolded(chatFoldKey('w1:channels'))).toBe(false)
    expect(localStorage.getItem(NAV_WIDTH_KEY)).toBe('300')
  })
})

describe('Restore defaults', () => {
  it('puts the widths and the folds back, and Undo brings them back as they were', () => {
    localStorage.setItem(NAV_WIDTH_KEY, '300')
    localStorage.setItem(THREAD_WIDTH_KEY, '500')
    localStorage.setItem(TICKET_WIDTH_KEY, '600')
    localStorage.setItem(navFoldKey('w1', 'docs'), '0')
    localStorage.setItem(chatFoldKey('w1:dms'), '0')
    localStorage.setItem('penfii.locale', 'ko-KR')
    localStorage.setItem('penfii.theme', 'dark')
    const undo = resetLayout()
    for (const key of [NAV_WIDTH_KEY, THREAD_WIDTH_KEY, TICKET_WIDTH_KEY, navFoldKey('w1', 'docs'), chatFoldKey('w1:dms')]) expect(localStorage.getItem(key)).toBeNull()
    // The language and the theme are other settings of the same page: not touched.
    expect(localStorage.getItem('penfii.locale')).toBe('ko-KR')
    expect(localStorage.getItem('penfii.theme')).toBe('dark')
    undo()
    expect(localStorage.getItem(NAV_WIDTH_KEY)).toBe('300')
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe('500')
    expect(localStorage.getItem(TICKET_WIDTH_KEY)).toBe('600')
    expect(readFolded(navFoldKey('w1', 'docs'))).toBe(true)
    expect(readFolded(chatFoldKey('w1:dms'))).toBe(true)
  })

  it('opens a folded section and returns a pane to its default width at once, and Undo folds and widens it again', () => {
    localStorage.setItem(navFoldKey('w1', 'docs'), '0')
    localStorage.setItem(NAV_WIDTH_KEY, '320')
    const fold = renderHook(() => useSectionFold(navFoldKey('w1', 'docs')))
    const width = renderHook(() => useResizableWidth({ name: 'nav', storageKey: NAV_WIDTH_KEY, min: 160, max: 900, fallback: 248, room: () => 900 }))
    expect(fold.result.current[0]).toBe(true)
    expect(width.result.current.width).toBe(320)
    let undo: () => void = () => undefined
    act(() => { undo = resetLayout() })
    expect(fold.result.current[0]).toBe(false)
    expect(width.result.current.width).toBe(248)
    act(() => undo())
    expect(fold.result.current[0]).toBe(true)
    expect(width.result.current.width).toBe(320)
  })
})

describe('a sidebar section', () => {
  const rows = <ul><li><a href="/x">Row</a></li></ul>
  // Each state is a new render inside the providers (`rerender` of the helper would drop them).
  const view = (node: ReactNode) => { cleanup(); renderWithProviders(node) }

  it('is one fold button that says whether it is open, and shows the unread total only while folded', () => {
    renderWithProviders(<SidebarSection foldKey={navFoldKey('w1', 'chat')} title="Chat" badge={4}>{rows}</SidebarSection>)
    const toggle = screen.getByRole('button', { name: 'Chat' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('link', { name: 'Row' })).toBeTruthy()
    expect(screen.queryByText('4')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('link', { name: 'Row' })).toBeNull()
    expect(screen.getByText('4')).toBeTruthy()
    expect(screen.getByText('4 unread')).toBeTruthy()
    expect(localStorage.getItem(navFoldKey('w1', 'chat'))).toBe('0')
  })

  it('stays folded when the person moves into it, and shows the row they are on under the header', () => {
    localStorage.setItem(navFoldKey('w1', 'docs'), '0')
    renderWithProviders(<SidebarSection foldKey={navFoldKey('w1', 'docs')} title="Docs" current={<a href="/d" aria-current="page">Current doc</a>}>{rows}</SidebarSection>)
    expect(screen.getByRole('button', { name: 'Docs' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('link', { name: 'Current doc' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Row' })).toBeNull()
  })

  it('has a "+" only where there is something to add, always shown, and a menu where there are several', () => {
    const run: string[] = []
    view(<SidebarSection foldKey={navFoldKey('w1', 'a')} title="A">{rows}</SidebarSection>)
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull()
    view(<SidebarSection foldKey={navFoldKey('w1', 'a')} title="A" add={{ label: 'Add', items: [{ id: 'one', label: 'One', run: () => run.push('one') }] }}>{rows}</SidebarSection>)
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(run).toEqual(['one'])
    view(<SidebarSection foldKey={navFoldKey('w1', 'a')} title="A" add={{ label: 'Add', items: [{ id: 'one', label: 'One', run: () => run.push('one') }, { id: 'two', label: 'Two', run: () => run.push('two') }] }}>{rows}</SidebarSection>)
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Two' }))
    expect(run).toEqual(['one', 'two'])
  })

  it('keeps loading, failure with a retry and the empty line inside the section', () => {
    const retries: number[] = []
    view(<SidebarSection foldKey={navFoldKey('w1', 'b')} title="B" state={{ kind: 'loading' }}>{rows}</SidebarSection>)
    expect(screen.getByRole('status')).toBeTruthy()
    view(<SidebarSection foldKey={navFoldKey('w1', 'b')} title="B" state={{ kind: 'error', message: 'Could not load B.', onRetry: () => retries.push(1) }}>{rows}</SidebarSection>)
    expect(screen.getByRole('alert').textContent).toContain('Could not load B.')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(retries).toEqual([1])
    view(<SidebarSection foldKey={navFoldKey('w1', 'b')} title="B" state={{ kind: 'empty', message: 'Nothing here' }}>{rows}</SidebarSection>)
    expect(screen.getByText('Nothing here')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'B' })).toBeTruthy()
  })
})
