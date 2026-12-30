import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DISPLAY_DEFAULT, readDisplay, saveDisplay } from '../design/display'
import { NoticeHost } from '../design/notices'
import { LOCALE_STORAGE_KEY } from '../i18n/messages'
import { renderWithProviders } from '../test/renderWithProviders'
import { DisplaySettings } from './DisplaySettings'

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
})
afterEach(() => saveDisplay(DISPLAY_DEFAULT))

const group = (name: string) => screen.getByRole('group', { name })
const checked = (name: string) => within(group(name)).getAllByRole('radio').filter((radio) => (radio as HTMLInputElement).checked)

describe('Settings › Appearance: text size and density (PFI-352)', () => {
  it('applies each of the three settings at once', () => {
    renderWithProviders(<DisplaySettings />)
    fireEvent.click(within(group('Interface text size')).getByRole('radio', { name: 'Very large' }))
    fireEvent.click(within(group('Content text size')).getByRole('radio', { name: 'Small' }))
    fireEvent.click(within(group('Density')).getByRole('radio', { name: 'Compact' }))
    expect(readDisplay()).toEqual({ ui: 'xlarge', content: 'small', density: 'compact' })
    expect(document.documentElement.style.fontSize).toBe('128.571%')
    expect(checked('Content text size')).toHaveLength(1)
  })

  it('has a preview that cannot be pressed or focused', () => {
    renderWithProviders(<DisplaySettings />)
    const preview = screen.getByRole('group', { name: 'Preview' })
    expect(preview.querySelector('button, a, input, select, textarea, [tabindex]')).toBeNull()
    expect(preview.querySelector('code')).not.toBeNull()
  })

  it('resets the three values only, with an undo, and is off when there is nothing to reset', () => {
    localStorage.setItem('penfii.theme', 'dark')
    renderWithProviders(<><DisplaySettings /><NoticeHost /></>)
    const reset = screen.getByRole('button', { name: 'Reset text size and density' }) as HTMLButtonElement
    expect(reset.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(within(group('Density')).getByRole('radio', { name: 'Comfortable' }))
    reset.focus()
    fireEvent.click(reset)
    expect(readDisplay()).toEqual(DISPLAY_DEFAULT)
    // The button that was just pressed says it does nothing now, and keeps the keyboard.
    expect(reset.disabled).toBe(false)
    expect(reset.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(reset)
    expect(localStorage.getItem('penfii.theme')).toBe('dark')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(readDisplay().density).toBe('comfortable')
    expect(checked('Density')[0]).toBe(within(group('Density')).getByRole('radio', { name: 'Comfortable' }))
  })
})
