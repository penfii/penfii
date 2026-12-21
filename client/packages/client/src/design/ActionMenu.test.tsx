import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../test/renderWithProviders'
import { ActionMenu } from './ActionMenu'

describe('ActionMenu', () => {
  it('opens a menu that is placed from the button, not inside a clipping table wrapper', () => {
    const onSelect = vi.fn()
    renderWithProviders(<ActionMenu label="Actions for Mina" items={[{ key: 'a', label: 'Make Admin', onSelect }, { key: 'b', label: 'Remove', onSelect, danger: true }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Mina' }))
    const menu = screen.getByRole('menu')
    expect(menu.style.position).toBe('fixed')
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Make Admin', 'Remove'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Make Admin' }))
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes on Escape and keeps the page scroll from closing it', () => {
    renderWithProviders(<ActionMenu label="Actions" items={[{ key: 'a', label: 'One', onSelect: () => {} }]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Actions' }))
    fireEvent.scroll(window)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  // M66: what a panel or dialog opened by the action records as the control it came from is whatever has the focus when the action
  // runs. The chosen row leaves with the menu; the button stays, so the focus is on the button by then.
  it('has the focus on its button, not on the chosen row, when the action runs', () => {
    let focusedWhenRun: Element | null = null
    renderWithProviders(<ActionMenu label="Actions" items={[{ key: 'a', label: 'Open form', onSelect: () => { focusedWhenRun = document.activeElement } }]} />)
    const button = screen.getByRole('button', { name: 'Actions' })
    fireEvent.click(button)
    screen.getByRole('menuitem', { name: 'Open form' }).focus()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open form' }))
    expect(focusedWhenRun).toBe(button)
  })

  // PFI-194: a keyboard person moves through the items with the arrows, Home and End; an item that is dimmed with a reason stays
  // reachable (aria-disabled, never acts), a plainly disabled one is skipped; Escape closes the menu and the focus is on the button.
  it('moves by arrows, Home and End, reaches a dimmed item that says why, and gives the focus back on Escape', () => {
    const onSelect = vi.fn()
    renderWithProviders(
      <ActionMenu
        label="Actions"
        items={[
          { key: 'a', label: 'Open', onSelect },
          { key: 'b', label: 'Skipped', onSelect, disabled: true },
          { key: 'c', label: 'Delete permanently…', onSelect, disabled: true, hint: 'Only a Workspace admin' },
        ]}
      />,
    )
    const button = screen.getByRole('button', { name: 'Actions' })
    fireEvent.click(button)
    const items = screen.getAllByRole('menuitem')
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(items[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[2])
    expect(items[2]!.getAttribute('aria-disabled')).toBe('true')
    expect(items[2]!.textContent).toContain('Only a Workspace admin')
    expect(items[1]!.hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(items[2]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(items[0]!, { key: 'End' })
    expect(document.activeElement).toBe(items[2])
    fireEvent.keyDown(items[2]!, { key: 'Home' })
    expect(document.activeElement).toBe(items[0])
    fireEvent.click(items[2]!)
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(items[0]!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(button)
  })
})
