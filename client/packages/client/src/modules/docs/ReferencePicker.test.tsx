import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getScopeDataset: vi.fn(), getDocTree: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { QueryWrapper } from '../../test/queryWrapper'
import { ReferencePicker } from './ReferencePicker'

beforeEach(() => {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  api.getScopeDataset.mockResolvedValue({ tickets: [{ id: 't1', key: 'PFI-001', title: 'Fix login', projectName: 'Penfii' }] })
})
afterEach(cleanup)

describe('the reference picker inside a form', () => {
  // The Create Ticket form holds the description editor, and with it this picker: Enter in its search box must not
  // also submit that form (the browser's implicit submission, which a handled keydown cancels).
  function mount(onPick = vi.fn(), onSubmit = vi.fn()) {
    render(
      <QueryWrapper><I18nProvider>
        <form onSubmit={(event) => { event.preventDefault(); onSubmit() }}>
          <ReferencePicker kind="TICKET" workspaceId="w" projectId="p" onPick={onPick} onClose={vi.fn()} />
          <button type="submit">Create</button>
        </form>
      </I18nProvider></QueryWrapper>,
    )
    return { onPick, onSubmit }
  }

  it('picks the first match on Enter and keeps the key from the form', async () => {
    const { onPick, onSubmit } = mount()
    await screen.findByText('PFI-001 Fix login')
    const search = screen.getByRole('searchbox', { name: 'Choose a Ticket' })
    fireEvent.change(search, { target: { value: 'login' } })
    expect(fireEvent.keyDown(search, { key: 'Enter' })).toBe(false)
    expect(onPick).toHaveBeenCalledWith('t1')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps Enter from the form when nothing matches, and picks nothing', async () => {
    const { onPick } = mount()
    await screen.findByText('PFI-001 Fix login')
    const search = screen.getByRole('searchbox', { name: 'Choose a Ticket' })
    fireEvent.change(search, { target: { value: 'nothing like this' } })
    expect(fireEvent.keyDown(search, { key: 'Enter' })).toBe(false)
    expect(onPick).not.toHaveBeenCalled()
  })

  it('leaves Enter alone while an IME is composing', async () => {
    const { onPick } = mount()
    await screen.findByText('PFI-001 Fix login')
    const search = screen.getByRole('searchbox', { name: 'Choose a Ticket' })
    expect(fireEvent.keyDown(search, { key: 'Enter', isComposing: true })).toBe(true)
    expect(onPick).not.toHaveBeenCalled()
  })
})
