import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Field } from '../design/ui'
import { LOCALE_STORAGE_KEY } from '../i18n/messages'
import { renderWithProviders } from '../test/renderWithProviders'
import { CountedInput, focusFirstOver } from './countedInput'

beforeEach(() => localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US'))
afterEach(() => { cleanup(); localStorage.removeItem(LOCALE_STORAGE_KEY) })

function Form({ onSubmit }: { onSubmit: () => void }) {
  const [name, setName] = useState('')
  const [reason, setReason] = useState('')
  return (
    <form onSubmit={(event) => { event.preventDefault(); if (!focusFirstOver(event.currentTarget)) onSubmit() }}>
      <Field label="Name" limit={{ value: name, max: 10 }}><input value={name} onChange={(event) => setName(event.target.value)} /></Field>
      <CountedInput aria-label="Reason" limit={20} value={reason} onChange={(event) => setReason(event.target.value)} />
      <button type="submit">Save</button>
    </form>
  )
}

describe('a limit the server counts (PFI-139)', () => {
  it('counts trimmed, one per scalar, with no cut: an emoji, a ZWJ family and a combining mark', () => {
    renderWithProviders(<Form onSubmit={() => undefined} />)
    const name = screen.getByLabelText('Name') as HTMLInputElement
    expect(name.maxLength).toBe(-1)
    // 👍 is one, the family 👨‍👩‍👧‍👦 is seven (four people and three joiners), e + U+0301 is two; the spaces are not counted.
    fireEvent.change(name, { target: { value: '  👍👍👍👍👍👍👍👍👍  ' } })
    expect(screen.getByText('9 of 10 characters · 1 left')).toBeTruthy()
    expect(name.getAttribute('aria-invalid')).toBeNull()
    fireEvent.change(name, { target: { value: '👨‍👩‍👧‍👦abc' } })
    expect(screen.getByText('10 of 10 characters · 0 left')).toBeTruthy()
    fireEvent.change(name, { target: { value: '👨‍👩‍👧‍👦abcd' } })
    expect(name.value).toBe('👨‍👩‍👧‍👦abcd')
    expect(name.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('11 of 10 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')).toBeTruthy()
    expect(name.getAttribute('aria-describedby')).toContain(screen.getByText(/11 of 10 characters/).id)
    fireEvent.change(name, { target: { value: 'é'.repeat(5) } })
    expect(name.getAttribute('aria-invalid')).toBeNull()
  })

  it('says nothing until the last tenth of the limit', () => {
    renderWithProviders(<Form onSubmit={() => undefined} />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'abcdefgh' } })
    expect(screen.queryByText(/of 10 characters/)).toBeNull()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'abcdefghi' } })
    expect(screen.getByText('9 of 10 characters · 1 left')).toBeTruthy()
  })

  it('takes a submit to the first input over its limit and keeps the text; a standalone input is counted the same', () => {
    let sent = 0
    renderWithProviders(<Form onSubmit={() => { sent += 1 }} />)
    const name = screen.getByLabelText('Name') as HTMLInputElement
    const reason = screen.getByLabelText('Reason') as HTMLInputElement
    fireEvent.change(reason, { target: { value: 'x'.repeat(21) } })
    fireEvent.change(name, { target: { value: 'y'.repeat(11) } })
    expect(reason.getAttribute('aria-invalid')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(sent).toBe(0)
    expect(document.activeElement).toBe(name)
    expect(name.value).toBe('y'.repeat(11))
    fireEvent.change(name, { target: { value: 'y' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(sent).toBe(0)
    expect(document.activeElement).toBe(reason)
    fireEvent.change(reason, { target: { value: 'x'.repeat(20) } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(sent).toBe(1)
  })

  it('finds nothing to focus when no input is over', () => {
    const { container } = render(<input />)
    expect(focusFirstOver(container)).toBe(false)
    expect(focusFirstOver(null)).toBe(false)
  })
})
