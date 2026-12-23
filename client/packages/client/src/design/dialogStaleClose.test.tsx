import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { Dialog } from './ui'

// What the browser does: close() takes the dialog down at once, and fires its `close` event later, as a task of its
// own. Input is a task too, and Chromium runs input first, so an answer and a new question can both come before it.
const queued: Array<() => void> = []
HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }
HTMLDialogElement.prototype.close = function close() {
  if (!this.hasAttribute('open')) return
  this.removeAttribute('open')
  queued.push(() => this.dispatchEvent(new Event('close')))
}

function Host() {
  const [open, setOpen] = useState(false)
  return (
    <I18nProvider>
      <button type="button" onClick={() => setOpen(true)}>ask</button>
      <Dialog open={open} title="Leave?" onClose={() => setOpen(false)}>
        <button type="button" onClick={() => setOpen(false)}>keep</button>
      </Dialog>
    </I18nProvider>
  )
}

afterEach(() => { cleanup(); queued.length = 0 })

describe('a dialog asked again before the close event of its last answer arrives', () => {
  it('stays open: the late close event belongs to the closing before, not to the new question', () => {
    render(<Host />)
    fireEvent.click(screen.getByText('ask'))
    const dialog = screen.getByRole('dialog', { name: 'Leave?' }) as HTMLDialogElement
    // The answer and the next question in one go, before the browser fires the answer's close event.
    fireEvent.click(screen.getByText('keep'))
    expect(dialog.hasAttribute('open')).toBe(false)
    fireEvent.click(screen.getByText('ask'))
    expect(dialog.hasAttribute('open')).toBe(true)
    act(() => { for (const fire of queued.splice(0)) fire() })
    expect(dialog.hasAttribute('open')).toBe(true)
  })

  it('still reports a close the browser made itself (the form method="dialog" or Escape)', () => {
    render(<Host />)
    fireEvent.click(screen.getByText('ask'))
    const dialog = screen.getByRole('dialog', { name: 'Leave?' }) as HTMLDialogElement
    act(() => { dialog.close() })
    act(() => { for (const fire of queued.splice(0)) fire() })
    // The owner heard it: asking again opens the dialog (its state went back to closed).
    fireEvent.click(screen.getByText('ask'))
    expect(dialog.hasAttribute('open')).toBe(true)
  })
})

describe('a dialog closed by its owner (a choice in it was made)', () => {
  it('is not reported as closed by the person: the close event that comes later must not undo the choice', () => {
    const closed = vi.fn()
    const dialog = (open: boolean) => <I18nProvider><Dialog open={open} title="Where?" onClose={closed}><p>body</p></Dialog></I18nProvider>
    const { rerender } = render(dialog(true))
    rerender(dialog(false))
    expect(queued).toHaveLength(1)
    act(() => { for (const fire of queued.splice(0)) fire() })
    expect(closed).not.toHaveBeenCalled()
  })
})
