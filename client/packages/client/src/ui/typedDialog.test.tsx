import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TypedDialog } from './TypedDialog'
import { I18nProvider } from '../i18n/I18nProvider'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => cleanup())

function Form({ onClose, sent }: { onClose: () => void; sent?: () => void }) {
  const [name, setName] = useState('Old')
  const [find, setFind] = useState('')
  return (
    <TypedDialog open title="New thing" onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); sent?.() }}>
        <input aria-label="Name" value={name} onChange={(event) => setName(event.target.value)} />
        <input aria-label="Find" type="search" value={find} onChange={(event) => setFind(event.target.value)} />
        <button type="submit">Send</button>
      </form>
    </TypedDialog>
  )
}

function mount(element: React.ReactNode) {
  const router = createMemoryRouter([{ path: '/form', element }, { path: '/other', element: <p>other page</p> }], { initialEntries: ['/form'] })
  render(<I18nProvider><RouterProvider router={router} /></I18nProvider>)
  return router
}
const name = () => screen.getByRole('textbox', { name: 'Name', hidden: true })
const type = (value: string) => {
  fireEvent.focus(name())
  fireEvent.input(name(), { target: { value } })
}
// Buttons are pressed in the dialog on top: the question when it is open, else the form.
const press = (label: string) => {
  const top = asked() ?? screen.getByRole('dialog', { name: 'New thing', hidden: true })
  fireEvent.click(within(top as HTMLElement).getByRole('button', { name: label, hidden: true }))
}
// The router's own question stays in the page, closed, while there is something to lose.
const asked = () => [...document.querySelectorAll('dialog[open]')].find((dialog) => dialog.textContent?.includes('Leave without saving?')) ?? null

describe('TypedDialog (PFI-258)', () => {
  it('closes at once when nothing was written: a prefilled box, a search, a change taken back', () => {
    const onClose = vi.fn()
    mount(<Form onClose={onClose} />)
    fireEvent.input(screen.getByRole('searchbox', { hidden: true }), { target: { value: 'ann' } })
    type('New')
    type('Old')
    press('Close')
    expect(asked()).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('asks on × and on Esc while something is written; keeping leaves it, discarding closes', () => {
    const onClose = vi.fn()
    mount(<Form onClose={onClose} />)
    type('Mine')
    press('Close')
    expect(asked()).not.toBeNull()
    press('Keep editing')
    expect(asked()).toBeNull()
    fireEvent(screen.getByRole('dialog', { name: 'New thing', hidden: true }), new Event('cancel', { cancelable: true }))
    expect(asked()).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    press('Discard')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('asks before a navigation leaves what is written, and not after it was sent', async () => {
    const router = mount(<Form onClose={vi.fn()} />)
    type('Mine')
    await act(() => router.navigate('/other'))
    expect(router.state.location.pathname).toBe('/form')
    press('Keep editing')
    press('Send')
    // The key-up of the Enter that sent the form.
    fireEvent.keyUp(name(), { key: 'Enter' })
    await act(() => router.navigate('/other'))
    expect(router.state.location.pathname).toBe('/other')
  })
})
