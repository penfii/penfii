import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { DocNode } from '@penfii/contracts'
import { renderWithProviders } from '../../test/renderWithProviders'

const api = vi.hoisted(() => ({ getDocTree: vi.fn(), getSpace: vi.fn(), getDoc: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { DocTree } from './DocTree'

// PFI-276: the tree is read again while someone uses it. What they are doing stays.
const doc = (id: string): DocNode => ({
  id, parentId: null, title: `Page ${id}`, position: 1, visibility: 'WORKSPACE', projectId: null, updatedAt: '2026-10-23T00:00:00Z', rights: { edit: true, manage: true },
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
})
afterEach(() => cleanup())

async function mount(pages: DocNode[], selectedId: string | null = null) {
  api.getDocTree.mockResolvedValue(pages)
  const view = renderWithProviders(<DocTree workspaceId="w" selectedId={selectedId} onSelect={() => undefined} />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
  await screen.findByRole('link', { name: /Page a/ })
  return {
    async readAgain(next: DocNode[]) {
      api.getDocTree.mockResolvedValue(next)
      await act(() => view.client.invalidateQueries({ queryKey: ['doc-tree'] }))
    },
  }
}
const link = (id: string) => screen.queryByRole('link', { name: new RegExp(`Page ${id}`) })

describe('a Doc tree that is read again', () => {
  it('keeps the tree a drag started in until the drag ends', async () => {
    const tree = await mount([doc('a'), doc('b')])
    const row = link('a')!.closest('.doc-tree-row')!
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    fireEvent.dragStart(row, { dataTransfer: { setData: () => {}, types: [] } })
    act(() => { vi.runAllTimers() })
    vi.useRealTimers()
    await tree.readAgain([doc('b'), doc('c')])
    expect([link('a') !== null, link('c') !== null]).toEqual([true, false])
    fireEvent.dragEnd(row)
    await waitFor(() => expect([link('a') !== null, link('c') !== null]).toEqual([false, true]))
  })

  it('keeps an opened branch open', async () => {
    const child = { ...doc('under'), parentId: 'a' }
    const tree = await mount([doc('a'), child])
    fireEvent.click(screen.getByRole('button', { name: 'Expand: Page a' }))
    expect(link('under')).not.toBeNull()
    await tree.readAgain([doc('a'), child, doc('c')])
    await screen.findByRole('link', { name: /Page c/ })
    expect(link('under')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Collapse: Page a' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('scrolls to the open page when it is first read, not at every read', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    try {
      const tree = await mount([doc('a'), doc('b')], 'a')
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1))
      await tree.readAgain([doc('a'), doc('b'), doc('c')])
      await screen.findByRole('link', { name: /Page c/ })
      expect(scroll).toHaveBeenCalledTimes(1)
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })

  it.each([
    ['keeps the row and the text while the page can still be read', () => Promise.resolve({}), true],
    ['drops them at once when the page is no longer the person’s', () => Promise.reject(new ApiError(404, 'not_found', 'gone')), false],
  ])('a row being renamed leaves the list: %s', async (_name, answer, kept) => {
    api.getDoc.mockImplementation(answer)
    const tree = await mount([doc('a'), doc('b')])
    fireEvent.focus(link('b')!)
    fireEvent.keyDown(link('b')!, { key: 'F2' })
    fireEvent.change(screen.getByDisplayValue('Page b'), { target: { value: 'half typed' } })
    await tree.readAgain([doc('a')])
    await waitFor(() => expect(api.getDoc).toHaveBeenCalledWith('b'))
    await waitFor(() => expect(screen.queryByDisplayValue('half typed') !== null).toBe(kept))
  })
})
