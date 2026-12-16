import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ docTicketSource: vi.fn(), me: vi.fn().mockResolvedValue({ id: 'u1' }), getSpace: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { useDocDerived } from './DocSourceBar'
import { deriveFromSelection, rememberDocSource } from './fromDoc'
import { renderWithProviders } from '../../test/renderWithProviders'

const source = { docId: 'd1', selKey: 'k1' }
const derived = deriveFromSelection('Buy milk', '[Minutes](penfii:doc/d1)')

function Probe({ projectId }: { projectId: string }) {
  const [form, setForm] = useState({ title: '', descriptionMd: 'typed' })
  const found = useDocDerived({ source, projectId, form, setForm, reseed: () => undefined, enabled: true })
  return (
    <div>
      <output aria-label="state">{found.state}</output>
      <output aria-label="title">{form.title}</output>
      <output aria-label="description">{form.descriptionMd}</output>
      <output aria-label="derivedFrom">{JSON.stringify(found.derivedFrom ?? null)}</output>
      {found.retake ? <button type="button" onClick={found.retake}>retake</button> : null}
      <button type="button" onClick={() => setForm({ title: '', descriptionMd: 'typed' })}>clear</button>
    </div>
  )
}

const text = (name: string) => screen.getByLabelText(name).textContent

describe('text from a Doc goes into a form only where the server says the target is no wider (PFI-105)', () => {
  beforeEach(() => {
    sessionStorage.clear()
    rememberDocSource('k1', { docId: 'd1', derived })
  })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('a safe target gets the title, the quote and the link, beside what was typed, and the server is told where they came from', async () => {
    api.docTicketSource.mockResolvedValue({ safe: true })
    renderWithProviders(<Probe projectId="p1" />)
    await waitFor(() => expect(text('title')).toBe('Buy milk'))
    expect(text('description')).toBe(`typed\n\n${derived.block}`)
    expect(JSON.parse(text('derivedFrom') ?? 'null')).toEqual({ docId: 'd1' })
    expect(api.docTicketSource).toHaveBeenCalledWith('d1', 'p1', undefined)
  })

  it('a wider target gets nothing of it, and the typed text is untouched', async () => {
    api.docTicketSource.mockResolvedValue({ safe: false })
    renderWithProviders(<Probe projectId="p1" />)
    await waitFor(() => expect(text('state')).toBe('wider'))
    expect(text('title')).toBe('')
    expect(text('description')).toBe('typed')
    expect(text('derivedFrom')).toBe('null')
  })

  it('a check that fails or a Doc that cannot be read leaves it out too', async () => {
    api.docTicketSource.mockRejectedValue(new ApiError(500, 'internal', 'x'))
    renderWithProviders(<Probe projectId="p1" />)
    await waitFor(() => expect(text('state')).toBe('unknown'))
    expect(text('title')).toBe('')
    cleanup()
    api.docTicketSource.mockRejectedValue(new ApiError(404, 'not_found', 'x'))
    renderWithProviders(<Probe projectId="p2" />)
    await waitFor(() => expect(text('state')).toBe('gone'))
    expect(text('description')).toBe('typed')
  })

  it('what a person took out is not put back unasked, and "use it again" puts it back for a safe target', async () => {
    api.docTicketSource.mockResolvedValue({ safe: true })
    renderWithProviders(<Probe projectId="p1" />)
    await waitFor(() => expect(text('title')).toBe('Buy milk'))
    fireEvent.click(screen.getByText('clear'))
    expect(text('title')).toBe('')
    fireEvent.click(await screen.findByText('retake'))
    expect(text('title')).toBe('Buy milk')
    expect(text('description')).toBe(`typed\n\n${derived.block}`)
  })
})
