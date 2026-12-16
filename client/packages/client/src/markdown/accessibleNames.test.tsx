import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithProviders } from '../test/renderWithProviders'
import { MarkdownView } from './MarkdownView'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

// The a11y pass (axe): a task-list box had no name (label), and a code block that scrolls sideways could not take the focus.
describe('names and keyboard access in rendered Markdown', () => {
  it('names a task-list box by its state', () => {
    renderWithProviders(<MarkdownView source={'- [x] shipped\n- [ ] waiting'} context="document" />)
    expect(screen.getByRole('checkbox', { name: 'Done' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'Not done' })).toBeTruthy()
  })

  it('lets the keyboard reach a code block that scrolls, and only one that scrolls', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
    const client = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get')
    width.mockReturnValue(100); client.mockReturnValue(100)
    const { unmount } = renderWithProviders(<MarkdownView source={'```ts\nconst a = 1\n```'} context="document" />)
    await screen.findByText(/const/)
    expect(screen.queryByRole('region', { name: 'Code' })).toBeNull()
    unmount()
    width.mockReturnValue(900)
    renderWithProviders(<MarkdownView source={'```ts\nconst a = 1\n```'} context="document" />)
    const region = await screen.findByRole('region', { name: 'Code' })
    expect(region.getAttribute('tabindex')).toBe('0')
    vi.restoreAllMocks()
  })

  it('also lets the keyboard reach a code block taller than its height (PFI-118), still as the one named region', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(320)
    renderWithProviders(<MarkdownView source={'```ts\nconst a = 1\n```'} context="document" />)
    const regions = await screen.findAllByRole('region', { name: 'Code' })
    expect(regions).toHaveLength(1)
    expect(regions[0]!.classList.contains('code-block-content'), 'the scroll body itself, nothing nested').toBe(true)
    expect(regions[0]!.querySelectorAll('[tabindex]')).toHaveLength(0)
    vi.restoreAllMocks()
  })
})
