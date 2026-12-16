import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithProviders } from '../../test/renderWithProviders'
import { ViewBar } from './ViewBar'
import { defaultDefinition } from './viewModel'

// What the screen asks the server and the test does not care about is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({ getFavorites: vi.fn() }))
vi.mock('../../api', () => ({ api }))
beforeEach(() => {
  api.getFavorites.mockResolvedValue([])
})

function bar(onChange: (definition: ReturnType<typeof defaultDefinition>) => void, definition = defaultDefinition()) {
  return (
    <ViewBar
      workspaceId="w1" target="PROJECT" layout="BOARD" isAdmin={false} views={[]} activeId={null} definition={definition} dirty={false}
      labels={[]} members={[]} types={[]} planning={undefined} density="basic" ownDisplay={false}
      onResetDisplay={vi.fn()} onLayout={vi.fn()} onSelect={vi.fn()} onChange={onChange} onReset={vi.fn()}
      onSave={vi.fn()} onSaveAs={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()}
    />
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

// X2-02: Firefox and WebKit render the address of an earlier key after the next key. Here the parent never passes the
// new text back while keys are typed, which is that order made certain.
describe('the Board search box', () => {
  it('keeps every letter typed before the address has caught up, and sends the text once typing rests', () => {
    const onChange = vi.fn()
    renderWithProviders(bar(onChange))
    const box = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search title or key' })
    for (const value of ['I', 'In', 'Inf', 'Info']) fireEvent.change(box, { target: { value } })
    expect(box.value).toBe('Info')
    act(() => { vi.runAllTimers() })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ filter: { text: 'Info' } })
  })
})
