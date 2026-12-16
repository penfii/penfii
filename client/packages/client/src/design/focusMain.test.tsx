import { act, cleanup, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { focusMainRegion } from './focusMain'
import { Dialog } from './ui'

HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }
HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open') }

// jsdom lays nothing out: an element counts as shown unless it carries `hidden`.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function rects(this: Element) {
    return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)))

function Page({ children }: { children?: React.ReactNode }) {
  return (
    <div className="product-main">
      <h2 hidden>hidden heading</h2>
      <h1>Board</h1>
      {children}
    </div>
  )
}

describe('focusMainRegion', () => {
  it("focuses the work region's first visible heading, made reachable by script only", () => {
    render(<Page />)
    focusMainRegion()
    const heading = screen.getByText('Board')
    expect(document.activeElement).toBe(heading)
    expect(heading.getAttribute('tabindex')).toBe('-1')
  })

  it('focuses the region itself when it has no heading', () => {
    const view = render(<div className="product-main"><p>no heading</p></div>)
    focusMainRegion()
    expect(document.activeElement).toBe(view.container.querySelector('.product-main'))
  })
})

// PFI-088 #7: a dialog entered from its address had <body> as its opener, and closing it left focus there.
describe('a dialog with nothing to give focus back to', () => {
  function Direct({ inPlace }: { inPlace: boolean }) {
    const [open, setOpen] = useState(true)
    return (
      <I18nProvider>
        <Page>
          {inPlace || open ? <Dialog open={open} title="Settings" onClose={() => setOpen(false)}><p>settings</p></Dialog> : null}
          <button type="button" onClick={() => setOpen(false)}>leave</button>
        </Page>
      </I18nProvider>
    )
  }

  it('gives focus to the page heading when it is removed', async () => {
    (document.activeElement as HTMLElement | null)?.blur()
    render(<Direct inPlace={false} />)
    act(() => { screen.getByText('leave').click() })
    ;(document.activeElement as HTMLElement | null)?.blur()
    await tick()
    expect(document.activeElement).toBe(screen.getByText('Board'))
  })

  it('gives focus to the page heading when it closes in place', async () => {
    (document.activeElement as HTMLElement | null)?.blur()
    render(<Direct inPlace />)
    act(() => { screen.getByText('leave').click() })
    ;(document.activeElement as HTMLElement | null)?.blur()
    await tick()
    expect(document.activeElement).toBe(screen.getByText('Board'))
  })
})

// KB-PANEL: a closing ticket panel removes the closed dialogs it holds; each moved the lost focus to the page heading
// before the panel could give it back to the card that opened it.
describe('a dialog that was never opened', () => {
  function Holder() {
    const [held, setHeld] = useState(true)
    return (
      <I18nProvider>
        <Page>
          {held ? <Dialog open={false} title="Leave?" onClose={() => undefined}><p>leave</p></Dialog> : null}
          <button type="button" onClick={() => setHeld(false)}>remove</button>
        </Page>
      </I18nProvider>
    )
  }

  it('does not move the focus when it is removed', async () => {
    render(<Holder />)
    act(() => { screen.getByText('remove').click() })
    ;(document.activeElement as HTMLElement | null)?.blur()
    await tick()
    expect(document.activeElement).toBe(document.body)
  })
})
