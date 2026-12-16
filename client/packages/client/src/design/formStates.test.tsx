import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { MultiSelect, SEARCH_FROM, type MultiSelectOption } from './MultiSelect'
import { Field, Select } from './ui'
import { useSubmitOnce } from './useSubmitOnce'

// PFI-089 #4 and #8: field states, lists and multi-selects shown the same way everywhere, and one request per submit.
beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)
const inI18n = (node: React.ReactNode) => render(<I18nProvider>{node}</I18nProvider>)

describe('a form field states what it needs', () => {
  it.each([
    ['required', 'Required'],
    ['recommended', 'Recommended'],
    ['optional', 'Optional'],
    ['auto', 'Filled in automatically'],
  ] as const)('marks a %s field beside its label and describes it to assistive technology, keeping the name', (need, text) => {
    inI18n(<Field label="Title" need={need}><input /></Field>)
    const input = screen.getByRole('textbox', { name: 'Title' })
    expect(input.closest('.field')?.className).toContain(`is-${need}`)
    expect(input.closest('.field')?.querySelector('.field-state')?.textContent).toBe(text)
    const described = (input.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent)
    expect(described).toContain(text)
    expect(input.getAttribute('aria-required')).toBe(need === 'required' ? 'true' : null)
  })

  it('makes a text field read-only and a choice aria-readonly, and says so', () => {
    inI18n(<><Field label="Key" readOnly><input defaultValue="OPS" /></Field><Field label="Kind" readOnly><Select><option>Bug</option></Select></Field></>)
    const key = screen.getByRole('textbox', { name: 'Key' }) as HTMLInputElement
    expect(key.readOnly).toBe(true)
    expect(screen.getByRole('combobox', { name: 'Kind' }).getAttribute('aria-readonly')).toBe('true')
    expect(key.closest('.field')?.querySelector('.field-state')?.textContent).toBe('Read-only')
  })

  it('shows an error under the field, outside the label, announced and tied to the control', () => {
    inI18n(<Field label="Name" hint="Shown to everyone" error="Enter a name."><input aria-describedby="own" /></Field>)
    // The hint stays inside the label as before, so it is part of the name; the error is not.
    const input = screen.getByRole('textbox', { name: 'Name Shown to everyone' })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe('Enter a name.')
    expect(alert.closest('label')).toBeNull()
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const ids = (input.getAttribute('aria-describedby') ?? '').split(' ')
    expect(ids[0]).toBe('own')
    expect(ids).toContain(alert.id)
    expect(ids.map((id) => document.getElementById(id)?.textContent)).not.toContain('Shown to everyone')
  })

  it('leaves a plain field as it was', () => {
    inI18n(<Field label="Plain"><input /></Field>)
    const input = screen.getByRole('textbox', { name: 'Plain' })
    expect(input.getAttribute('aria-describedby')).toBeNull()
    expect(input.getAttribute('aria-required')).toBeNull()
    expect(input.closest('.field')?.className).toBe('field')
  })
})

const teams = (count: number): MultiSelectOption[] => Array.from({ length: count }, (_, index) => ({ value: `t${String(index)}`, label: `Team ${String(index)}` }))
function Harness({ options, start = [], readOnly = false, error }: { options: MultiSelectOption[]; start?: string[]; readOnly?: boolean; error?: string }) {
  const [value, setValue] = useState<string[]>(start)
  return <MultiSelect label="Teams" need="optional" options={options} value={value} onChange={setValue} readOnly={readOnly} error={error} />
}
const chips = () => [...document.querySelectorAll('.multi-select-chips li span')].map((chip) => chip.textContent)

describe('the common multi-select', () => {
  it('lists the options without a search when there are few, chooses and removes from the keyboard, and shows chips', () => {
    inI18n(<Harness options={teams(3)} />)
    expect(screen.queryByRole('combobox')).toBeNull()
    const list = screen.getByRole('listbox', { name: /Teams/ })
    expect(list.getAttribute('aria-multiselectable')).toBe('true')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    fireEvent.keyDown(list, { key: 'End' })
    fireEvent.keyDown(list, { key: ' ' })
    expect(chips()).toEqual(['Team 1', 'Team 2'])
    expect(within(list).getByRole('option', { name: /Team 1/ }).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(chips()).toEqual(['Team 1'])
    fireEvent.click(screen.getByRole('button', { name: 'Remove Team 1' }))
    expect(chips()).toEqual([])
  })

  it(`searches from ${String(SEARCH_FROM)} options on, says when nothing matches, and Backspace in an empty search removes the last choice`, () => {
    inI18n(<Harness options={teams(SEARCH_FROM)} start={['t0', 't1']} />)
    const search = screen.getByRole('combobox', { name: /Teams/ })
    fireEvent.change(search, { target: { value: 'team 11' } })
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((option) => option.textContent)).toEqual(['Team 11'])
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(chips()).toEqual(['Team 0', 'Team 1', 'Team 11'])
    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(screen.getByRole('status').textContent).toBe('Nothing matches "zzz".')
    fireEvent.change(search, { target: { value: '' } })
    fireEvent.keyDown(search, { key: 'Backspace' })
    expect(chips()).toEqual(['Team 0', 'Team 1'])
  })

  it('shows a read-only choice without remove buttons and ignores picks; an error is announced', () => {
    inI18n(<Harness options={teams(3)} start={['t2']} readOnly error="Pick at least one team." />)
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: /Team 0/ }))
    expect(chips()).toEqual(['Team 2'])
    expect(screen.getByRole('listbox').getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toBe('Pick at least one team.')
    expect(document.querySelector('.field-state')?.textContent).toBe('Optional · Read-only')
  })

  it('says when there is nothing to choose from', () => {
    inI18n(<MultiSelect label="Teams" options={[]} value={[]} onChange={() => undefined} emptyText="Make a team first." />)
    expect(screen.getByText('Make a team first.')).toBeTruthy()
  })
})

describe('one request per submit', () => {
  it('skips a second submit while the first is on its way, returns a failure instead of throwing, and is free again after', async () => {
    const { result } = renderHook(() => useSubmitOnce())
    let finish: (value: string) => void = () => undefined
    let first: Promise<unknown> = Promise.resolve()
    act(() => { first = result.current.run(() => new Promise<string>((resolve) => { finish = resolve })) })
    expect(result.current.busy).toBe(true)
    expect(result.current.isWorking()).toBe(true)
    let second: unknown
    await act(async () => { second = await result.current.run(() => Promise.resolve('again')) })
    expect(second).toEqual({ status: 'skipped' })
    await act(async () => { finish('saved'); await first })
    await expect(first).resolves.toEqual({ status: 'done', value: 'saved' })
    expect(result.current.busy).toBe(false)
    let failed: unknown
    await act(async () => { failed = await result.current.run(() => Promise.reject(new Error('offline'))) })
    expect(failed).toMatchObject({ status: 'failed' })
    expect(result.current.isWorking()).toBe(false)
  })
})

describe('the multi-select reads its choice where it is asked for (PR-04)', () => {
  it('shows the chosen chips under the label, and marks the choice, not the first option, before anything is touched', () => {
    inI18n(<Harness options={teams(3)} start={['t2']} />)
    const label = document.querySelector('.multi-select .field-label')!
    const chips = screen.getByRole('list', { name: /Teams/ })
    expect(label.compareDocumentPosition(chips) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const first = screen.getByRole('option', { name: 'Team 0' })
    // The active option is a keyboard position, not a choice: it carries no class that paints it like one.
    expect(first.getAttribute('aria-selected')).toBe('false')
    expect(first.classList.contains('is-chosen')).toBe(false)
    expect(screen.getByRole('option', { name: /Team 2/ }).classList.contains('is-chosen')).toBe(true)
  })
})
