// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { createPortal } from 'react-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { HostSlot, useSlotElements } from './stableSlots'

/** A shell that swaps its frame the way a resize across the phone width does, with the page rendered once into its host. */
function Shell({ phone, page = true }: { phone: boolean; page?: boolean }) {
  const slots = useSlotElements()
  return (
    <>
      {phone ? (
        <section data-frame="phone">
          <HostSlot host={slots.page} />
        </section>
      ) : (
        <div data-frame="desktop">
          <nav />
          <HostSlot host={slots.page} />
        </div>
      )}
      {page ? createPortal(<textarea aria-label="body" defaultValue="one two three four" />, slots.page) : null}
    </>
  )
}

afterEach(() => {
  cleanup()
})

describe('the page host moved between frames', () => {
  it('keeps the editor focused with its caret and selection when the frame changes, both ways', () => {
    const view = render(<Shell phone={false} />)
    const box = view.getByLabelText('body') as HTMLTextAreaElement
    box.focus()
    box.setSelectionRange(4, 7, 'backward')
    view.rerender(<Shell phone />)
    expect(box.closest('[data-frame]')?.getAttribute('data-frame')).toBe('phone')
    expect(document.activeElement).toBe(box)
    expect([box.selectionStart, box.selectionEnd, box.selectionDirection]).toEqual([4, 7, 'backward'])
    box.setSelectionRange(8, 8)
    view.rerender(<Shell phone={false} />)
    expect(box.closest('[data-frame]')?.getAttribute('data-frame')).toBe('desktop')
    expect(document.activeElement).toBe(box)
    expect([box.selectionStart, box.selectionEnd]).toEqual([8, 8])
  })

  it('gives focus to nothing when nothing in the page had it', () => {
    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()
    const view = render(<Shell phone={false} />)
    view.rerender(<Shell phone />)
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('leaves nothing in the document when the shell goes away', async () => {
    const view = render(<Shell phone={false} />)
    view.unmount()
    await act(async () => {
      await Promise.resolve()
    })
    expect(document.querySelector('textarea')).toBeNull()
    expect(document.querySelector('.product-main')).toBeNull()
  })
})
