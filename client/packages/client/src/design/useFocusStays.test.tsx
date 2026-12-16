import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { useFocusStays } from './useFocusStays'

function Table({ editor, loaded = true, saving = false }: { editor: boolean; loaded?: boolean; saving?: boolean }) {
  const stays = useFocusStays('tr', 'select')
  if (!loaded) return <p>Loading</p>
  return (
    <table ref={stays}>
      <tbody>
        <tr>
          <td><select aria-label="Role" disabled={saving}><option>Editor</option><option>Viewer</option></select></td>
          <td>{editor ? <input type="checkbox" aria-label="Waive" /> : <small>none</small>}</td>
        </tr>
      </tbody>
    </table>
  )
}

afterEach(cleanup)

// SEL-3: Tab moves to the row's checkbox, the saved role removes it, and the focus fell to the top of the page.
describe('the focused control of a row goes away', () => {
  it('moves the focus to the row\'s select instead of the page top', async () => {
    const { rerender } = render(<Table editor />)
    screen.getByRole('checkbox', { name: 'Waive' }).focus()
    expect(document.activeElement).toBe(screen.getByRole('checkbox'))
    rerender(<Table editor={false} />)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Role' })))
  })

  // The permissions table appears after its data: the hook must attach then, not when the component first renders.
  it('works for a table that appears after the first render', async () => {
    const { rerender } = render(<Table editor loaded={false} />)
    rerender(<Table editor />)
    screen.getByRole('checkbox', { name: 'Waive' }).focus()
    rerender(<Table editor={false} />)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Role' })))
  })

  // The role is saved and its select is disabled until the list has been read again: that is when the checkbox goes away.
  it('waits for a select that is disabled while it saves', async () => {
    const { rerender } = render(<Table editor />)
    screen.getByRole('checkbox', { name: 'Waive' }).focus()
    rerender(<Table editor saving />)
    rerender(<Table editor={false} saving />)
    await Promise.resolve()
    expect(document.activeElement).toBe(document.body)
    rerender(<Table editor={false} />)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Role' })))
  })

  it('leaves the focus alone when it is somewhere else or the control stays', async () => {
    const { rerender } = render(<><button type="button">elsewhere</button><Table editor /></>)
    screen.getByRole('button', { name: 'elsewhere' }).focus()
    rerender(<><button type="button">elsewhere</button><Table editor={false} /></>)
    await Promise.resolve()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'elsewhere' }))
  })
})
