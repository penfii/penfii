import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocNode } from '@penfii/contracts'
import { renderWithProviders } from '../../test/renderWithProviders'

const api = vi.hoisted(() => ({ getDocTree: vi.fn(), getSpace: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { DocTree } from './DocTree'

// PFI-228 AC 11: a list of many pages draws its first 200, the open page wherever it is, and more on request.
const doc = (n: number, parentId: string | null = null): DocNode => ({
  id: `${parentId ?? 'top'}-${n}`, parentId, title: `Page ${parentId ?? 'top'} ${n}.`, position: n, visibility: 'WORKSPACE', projectId: null, updatedAt: '2026-10-23T00:00:00Z', rights: { edit: true, manage: true },
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  sessionStorage.clear()
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
})
afterEach(() => cleanup())

const rows = () => document.querySelectorAll('.doc-tree-row').length

const mount = () => renderWithProviders(<DocTree workspaceId="w" selectedId={null} onSelect={() => undefined} />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
const topPages = (count: number) => Array.from({ length: count }, (_, n) => doc(n + 1))

describe('a Doc list of many pages', () => {
  it('draws 200 rows in all while searching, not 200 of each list', async () => {
    api.getDocTree.mockResolvedValue([...topPages(150), ...Array.from({ length: 100 }, (_, n) => doc(n + 1, 'top-1'))])
    mount()
    await screen.findByRole('link', { name: /Page top 1\./ })
    fireEvent.change(document.querySelector('.doc-tree-search')!, { target: { value: 'Page' } })
    await waitFor(() => expect(rows()).toBe(200))
  })

  it('keeps how far a list was opened when the tree comes back', async () => {
    api.getDocTree.mockResolvedValue(topPages(1000))
    const first = mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Show more (200/1,000)' }))
    expect(rows()).toBe(400)
    first.unmount()
    mount()
    await screen.findByRole('link', { name: /Page top 1\./ })
    expect(rows()).toBe(400)
  })

  it('has at most 3,000 elements for 1,000 pages beside each other', async () => {
    api.getDocTree.mockResolvedValue(topPages(1000))
    const { container } = mount()
    await screen.findByRole('link', { name: /Page top 1\./ })
    expect(rows()).toBe(200)
    expect(container.querySelectorAll('*').length).toBeLessThanOrEqual(3_000)
  })

  it('draws 200 and the open page further down, opening a branch takes no row away, and more on request', async () => {
    const top = [doc(1), ...Array.from({ length: 999 }, (_, n) => doc(n + 2))]
    api.getDocTree.mockResolvedValue([...top, ...Array.from({ length: 3 }, (_, n) => doc(n + 1, 'top-1'))])
    renderWithProviders(<DocTree workspaceId="w" selectedId="top-900" onSelect={() => undefined} />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    await screen.findByRole('link', { name: /Page top 900\./ })
    expect(rows()).toBe(201)
    expect(screen.getByText('900 / 1,000')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^Expand: Page top 1\./ }))
    expect(rows()).toBe(204)
    fireEvent.click(screen.getByRole('button', { name: 'Show more (200/1,000)' }))
    expect(rows()).toBe(404)
    fireEvent.click(screen.getByRole('button', { name: 'Show up to here' }))
    await waitFor(() => expect(rows()).toBe(903))
    expect(screen.queryByText('900 / 1,000')).toBeNull()
  })
})
