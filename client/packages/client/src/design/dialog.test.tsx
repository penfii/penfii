import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { Dialog } from './ui'

// jsdom has no <dialog> modal behaviour: model what the browser does when a modal dialog is closed.
const closed: string[] = []
HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }
HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); closed.push('close') }

function Host() {
  const [open, setOpen] = useState(false)
  return (
    <I18nProvider>
      <button type="button" onClick={() => setOpen(true)}>open</button>
      {open ? <Dialog open title="T" onClose={() => setOpen(false)}><p>body</p></Dialog> : null}
    </I18nProvider>
  )
}

// A dialog removed while open gives focus back from a timer (Dialog's unmount). Let that timer run before the next test starts,
// or it moves the next test's focus (PFI-121, found with --sequence.shuffle): a 0 ms timer queued after it runs after it.
afterEach(async () => {
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 0))
  closed.length = 0
})

describe('Dialog mounted on demand', () => {
  it('is simply removed when its owner closes it', () => {
    render(<Host />)
    fireEvent.click(screen.getByText('open'))
    expect(screen.getByText('body')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: /close|닫기/i })[0] as Element)
    expect(screen.queryByText('body')).toBeNull()
    expect(closed).toEqual([])
  })

  it('gives focus back to the button that opened it when it is removed while open', async () => {
    render(<Host />)
    const trigger = screen.getByText('open')
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getAllByRole('button', { name: /close|닫기/i })[0] as Element)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(document.activeElement).toBe(trigger)
  })
})

function Nested({ onOuterClose }: { onOuterClose: () => void }) {
  const [inner, setInner] = useState(false)
  return (
    <I18nProvider>
      <Dialog open title="Outer" onClose={onOuterClose}>
        <button type="button" onClick={() => setInner(true)}>ask</button>
        <Dialog open={inner} title="Inner" onClose={() => setInner(false)}><p>inner body</p></Dialog>
      </Dialog>
    </I18nProvider>
  )
}

describe('a dialog that was never opened', () => {
  it('leaves focus alone when it goes away (a frame swapped by a resize), though focus is on <body>', async () => {
    const view = render(
      <I18nProvider>
        <main className="product-main"><h1>Page</h1></main>
        <Dialog open={false} title="T" onClose={() => undefined}><p>body</p></Dialog>
      </I18nProvider>,
    )
    ;(document.activeElement as HTMLElement | null)?.blur()
    view.rerender(
      <I18nProvider>
        <main className="product-main"><h1>Page</h1></main>
      </I18nProvider>,
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(document.activeElement).toBe(document.body)
  })
})

describe('a dialog opened from inside another', () => {
  it('closes alone: its close and Escape (cancel) do not close the dialog around it', () => {
    let outerClosed = 0
    render(<Nested onOuterClose={() => { outerClosed += 1 }} />)
    fireEvent.click(screen.getByText('ask'))
    const inner = screen.getByText('inner body').closest('dialog') as HTMLDialogElement
    // The browser's Escape: a cancel event on the inner dialog.
    fireEvent(inner, new Event('cancel', { cancelable: true }))
    expect(outerClosed).toBe(0)
    // The inner one closing (answered, or closed by its owner) fires close on it.
    fireEvent(inner, new Event('close'))
    expect(outerClosed).toBe(0)
    // The outer one's own events still close it.
    const outer = screen.getByText('ask').closest('dialog') as HTMLDialogElement
    fireEvent(outer, new Event('cancel', { cancelable: true }))
    expect(outerClosed).toBe(1)
  })
})

describe('Dialog initial focus', () => {
  function Open({ children }: { children: React.ReactNode }) {
    return (
      <I18nProvider>
        <Dialog open title="T" onClose={() => undefined}>{children}</Dialog>
      </I18nProvider>
    )
  }
  const active = () => document.activeElement as HTMLElement

  it('focuses the element marked data-autofocus first', () => {
    render(<Open><input aria-label="a" /><button type="button" data-autofocus>safe</button></Open>)
    expect(active().textContent).toBe('safe')
  })

  it('focuses the first enabled form field, skipping disabled, readonly and hidden ones', () => {
    render(<Open><button type="button">before</button><input aria-label="h" type="hidden" /><input aria-label="d" disabled /><input aria-label="r" readOnly /><select aria-label="s"><option>x</option></select><input aria-label="late" /></Open>)
    expect(active().getAttribute('aria-label')).toBe('s')
  })

  // UI-2 R-9: Settings opened at Audit log had its focus ring on "Profile", the first link of the sidebar.
  it('without fields focuses the link of what is shown, not the first one', () => {
    render(<Open><a href="#a">Profile</a><a href="#b" aria-current="page">Audit log</a></Open>)
    expect(active().textContent).toBe('Audit log')
  })

  it('in a group of radio buttons focuses the chosen one, where Space changes nothing', () => {
    render(<Open><label><input type="radio" name="language" defaultChecked={false} />한국어</label><label><input type="radio" name="language" defaultChecked />English</label></Open>)
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'English' }))
  })

  it('without fields focuses the first focusable of the body, then the close button', () => {
    const first = render(<Open><a href="#x">link</a><button type="button">b</button></Open>)
    expect(active().textContent).toBe('link')
    first.unmount()
    render(<Open><p>text only</p></Open>)
    expect(active().getAttribute('aria-label')).toMatch(/close|닫기/i)
  })
})

// UI-2 C-2: WebKit scrolls to a focused element only later, so what is out of sight is never focused at all.
describe('a confirmation in a window lower than itself', () => {
  it('opens at its top, with the focus on the dialog and never on the button below', () => {
    const height = { scrollHeight: 600, clientHeight: 200 }
    for (const [name, value] of Object.entries(height)) Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, get: () => value })
    const real = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function box() { return { bottom: this.textContent === 'Cancel' ? 600 : 200 } as DOMRect }
    const focused: string[] = []
    const onFocus = (event: Event) => focused.push((event.target as HTMLElement).tagName)
    document.addEventListener('focusin', onFocus)
    try {
      render(<I18nProvider><Dialog open title="T" onClose={() => {}}><p>read me</p><button type="button" data-autofocus>Cancel</button></Dialog></I18nProvider>)
      expect(document.activeElement).toBe(screen.getByRole('dialog'))
      expect(focused).toEqual(['DIALOG'])
    } finally {
      document.removeEventListener('focusin', onFocus)
      HTMLElement.prototype.getBoundingClientRect = real
      for (const name of Object.keys(height)) delete (HTMLDialogElement.prototype as unknown as Record<string, unknown>)[name]
    }
  })
})
