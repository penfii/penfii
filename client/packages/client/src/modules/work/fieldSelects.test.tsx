import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '../../i18n/I18nProvider'
import { PriorityField } from './fields'

afterEach(cleanup)

// SEL-2: a ticket property's select is disabled by the panel while its save runs (`busy`): the value just chosen stays shown
// meanwhile, and the saved one is shown again when the save did not change it.
describe('a ticket property select while its save runs', () => {
  const view = (value: string | null, disabled: boolean, onChange = vi.fn()) => (
    <I18nProvider><PriorityField value={value} disabled={disabled} onChange={onChange} /></I18nProvider>
  )
  const box = () => screen.getByRole<HTMLSelectElement>('combobox')

  it('shows the chosen value while the save runs, keeps it when saved, shows the old one when refused', () => {
    const onChange = vi.fn()
    const { rerender } = render(view('LOW', false, onChange))
    fireEvent.change(box(), { target: { value: 'HIGH' } })
    expect(onChange).toHaveBeenCalledWith('HIGH')
    rerender(view('LOW', true, onChange))
    expect(box().value).toBe('HIGH')
    rerender(view('LOW', false, onChange))
    expect(box().value).toBe('LOW')

    fireEvent.change(box(), { target: { value: 'URGENT' } })
    rerender(view('LOW', true, onChange))
    rerender(view('URGENT', false, onChange))
    expect(box().value).toBe('URGENT')
  })
})
