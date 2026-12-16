import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMemoryRouter, RouterProvider, useNavigate } from 'react-router'
import { useScrollMemory } from './useScrollMemory'

// jsdom does not lay out: a scroll offset is a plain value here, as the browser keeps it.
const offsets = new WeakMap<Element, number>()
const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get(this: Element) { return offsets.get(this) ?? 0 }, set(this: Element, value: number) { offsets.set(this, value) } })
})
afterEach(() => {
  cleanup()
  if (original) Object.defineProperty(Element.prototype, 'scrollTop', original)
})

function List() {
  const ref = useScrollMemory('work')
  const navigate = useNavigate()
  return (
    <>
      <div data-testid="scroll" ref={ref} />
      <button type="button" onClick={() => void navigate('/home')}>Home</button>
    </>
  )
}
function Home() {
  const navigate = useNavigate()
  return (
    <>
      <button type="button" onClick={() => void navigate(-1)}>Back</button>
      <button type="button" onClick={() => void navigate('/work')}>Work tab</button>
    </>
  )
}

function mount() {
  const router = createMemoryRouter([{ path: '/work', element: <List /> }, { path: '/home', element: <Home /> }], { initialEntries: ['/work'] })
  render(<RouterProvider router={router} />)
}
const scroll = () => screen.getByTestId('scroll')

describe('the place in a Work list on return (PR-10, M46)', () => {
  it('is restored by Back, and a link opens at the top', async () => {
    mount()
    scroll().scrollTop = 1750
    fireEvent.scroll(scroll())
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Back' })) })
    expect((await screen.findByTestId('scroll')).scrollTop).toBe(1750)
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Work tab' })) })
    expect((await screen.findByTestId('scroll')).scrollTop).toBe(0)
  })
})
