import { act, cleanup, render, screen } from '@testing-library/react'
import { Component, Suspense, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { preloadable } from './preloadable'

afterEach(cleanup)

const module = { Hello: ({ who }: { who?: string }) => <p>hello {who}</p> }

describe('preloadable', () => {
  it('renders at once, with no fallback, when it was loaded ahead', async () => {
    const load = vi.fn(() => Promise.resolve(module))
    const Hello = preloadable(load, 'Hello')
    await Hello.preload()
    await Hello.preload()
    render(<Suspense fallback={<p>loading</p>}><Hello who="there" /></Suspense>)
    // Synchronous: the first commit already shows the component.
    expect(screen.getByText('hello there')).toBeTruthy()
    expect(screen.queryByText('loading')).toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('loads on first use like React.lazy when nobody loaded it ahead', async () => {
    let resolve: (value: typeof module) => void = () => {}
    const Hello = preloadable(() => new Promise<typeof module>((done) => { resolve = done }), 'Hello')
    await act(async () => { render(<Suspense fallback={<p>loading</p>}><Hello who="later" /></Suspense>) })
    expect(screen.getByText('loading')).toBeTruthy()
    await act(async () => { resolve(module) })
    expect(await screen.findByText('hello later')).toBeTruthy()
  })

  // The page leaves while a preload is under way (or the network loses it): the load fails, and nothing may report that as
  // an uncaught error; the screen, drawn later, still loads the module.
  it('reports no uncaught error when a preload fails, and loads the module again on first use', async () => {
    const uncaught = watchUnhandled()
    const load = vi.fn<() => Promise<typeof module>>()
      .mockRejectedValueOnce(new TypeError('error loading dynamically imported module'))
      .mockRejectedValueOnce(new TypeError('error loading dynamically imported module'))
      .mockResolvedValue(module)
    const Hello = preloadable(load, 'Hello')
    await expect(Hello.preload()).rejects.toThrow('error loading dynamically imported module')
    await settle()
    expect(uncaught.reasons).toEqual([])
    await act(async () => { render(<Suspense fallback={<p>loading</p>}><Hello who="again" /></Suspense>) })
    expect(await screen.findByText('hello again')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(3)
    uncaught.stop()
  })

  // A navigation cuts off the load the screen waits for: the first failure goes unseen, since the page being left never
  // sees the second try end. A screen still there is drawn by that second try.
  it('tries a load the screen waits for once more before it fails, so a load cut off once still draws the screen', async () => {
    const uncaught = watchUnhandled()
    const tries: Array<{ resolve: (value: typeof module) => void; reject: (reason: unknown) => void }> = []
    const load = vi.fn(() => new Promise<typeof module>((resolve, reject) => { tries.push({ resolve, reject }) }))
    const Hello = preloadable(load, 'Hello')
    await act(async () => { render(<Catch><Suspense fallback={<p>loading</p>}><Hello who="still" /></Suspense></Catch>) })
    await act(async () => { tries[0].reject(new TypeError('error loading dynamically imported module')) })
    expect(screen.getByText('loading')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(2)
    await act(async () => { tries[1].resolve(module) })
    expect(await screen.findByText('hello still')).toBeTruthy()
    await settle()
    expect(uncaught.reasons).toEqual([])
    uncaught.stop()
  })

  it('hands a load the screen waited for that fails twice to its error boundary, like React.lazy, and reports no uncaught error', async () => {
    const uncaught = watchUnhandled()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const load = vi.fn(() => Promise.reject<typeof module>(new TypeError('error loading dynamically imported module')))
    const Hello = preloadable(load, 'Hello')
    await act(async () => { render(<Catch><Suspense fallback={<p>loading</p>}><Hello who="never" /></Suspense></Catch>) })
    expect(await screen.findByText('failed: error loading dynamically imported module')).toBeTruthy()
    await settle()
    expect(uncaught.reasons).toEqual([])
    expect(load).toHaveBeenCalledTimes(2)
    uncaught.stop()
    vi.restoreAllMocks()
  })
})

class Catch extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  override render() {
    return this.state.error ? <p>failed: {this.state.error.message}</p> : this.props.children
  }
}

/** Unhandled rejections are reported after the microtasks have run, so a test waits a task before it looks. */
const settle = () => new Promise((done) => setTimeout(done, 0))

function watchUnhandled() {
  const reasons: unknown[] = []
  const listener = (reason: unknown) => { reasons.push(reason) }
  process.on('unhandledRejection', listener)
  return { reasons, stop: () => process.off('unhandledRejection', listener) }
}
