import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { NoticeHost, dismissNotice, notify } from './notices'

// jsdom has no modal behaviour: `open` is the whole of it.
HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }

beforeEach(() => { localStorage.setItem('penfii.locale', 'en-US') })
afterEach(() => {
  act(() => dismissNotice())
  cleanup()
})

describe('a notice over a modal dialog (PFI-177)', () => {
  it('lives inside the dialog that is open, so its Undo can be seen and reached, and goes back to the page when it closes', async () => {
    const run = vi.fn()
    render(
      <I18nProvider>
        <NoticeHost />
        <dialog data-testid="settings" aria-label="Settings"><button type="button">Close</button></dialog>
      </I18nProvider>,
    )
    const dialog = screen.getByTestId('settings') as HTMLDialogElement
    act(() => notify({ message: 'Turned off', action: { label: 'Undo', run } }))
    // Nothing modal is open: the notice is on the page.
    expect(document.body.querySelector(':scope > .notice-host, :scope > div > .notice-host')).not.toBeNull()
    expect(dialog.querySelector('.notice-host')).toBeNull()
    await act(async () => {
      dialog.showModal()
      await Promise.resolve()
    })
    const undo = await screen.findByRole('button', { name: 'Undo' })
    expect(dialog.contains(undo)).toBe(true)
    expect(dialog.querySelectorAll('.notice-host')).toHaveLength(1)
    expect(document.querySelectorAll('.notice-host')).toHaveLength(1)
    // It follows in the dialog's tab order after the dialog's own controls.
    const order = Array.from(dialog.querySelectorAll('button')).map((button) => button.textContent)
    expect(order).toEqual(['Close', 'Undo'])
    await act(async () => {
      dialog.removeAttribute('open')
      await Promise.resolve()
    })
    expect(dialog.querySelector('.notice-host')).toBeNull()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy()
    act(() => screen.getByRole('button', { name: 'Undo' }).click())
    expect(run).toHaveBeenCalledTimes(1)
  })
})
