// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useState } from 'react'

const api = vi.hoisted(() => ({ me: vi.fn(), getDocTemplates: vi.fn(), referenceCandidates: vi.fn(), searchDirectory: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TicketMarkdownEditor } from './TicketMarkdown'
import { renderWithProviders } from '../../test/renderWithProviders'

function Box() {
  const [value, setValue] = useState('')
  return <TicketMarkdownEditor workspaceId="w1" context="comment" label="Text" toolbar="full" value={value} onChange={setValue} />
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.searchDirectory.mockResolvedValue({ items: [] })
  api.referenceCandidates.mockResolvedValue({ tickets: [], docs: [] })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

// The @ list is the same in a Ticket as in a Doc or a chat: with people in the list, three Tickets or Docs, not eight.
it('asks for as many references beside the people as the Doc and chat editors do', async () => {
  renderWithProviders(<Box />)
  const box = await screen.findByRole('textbox', { name: 'Text' })
  fireEvent.input(box, { target: { value: '@ab' } })
  await waitFor(() => expect(api.referenceCandidates).toHaveBeenCalled())
  expect(api.referenceCandidates.mock.calls[0]![1]).toMatchObject({ q: 'ab', limit: 3 })
})

// A bare @ asks only for people: the server refuses an empty reference query, and the list showed its error (QA review, PFI-049).
it('a bare @ lists people without asking for Tickets or Docs', async () => {
  api.searchDirectory.mockResolvedValue({ results: [{ type: 'person', person: { id: 'u2', displayName: 'Bob' } }] })
  renderWithProviders(<Box />)
  const box = await screen.findByRole('textbox', { name: 'Text' })
  fireEvent.input(box, { target: { value: '@' } })
  await waitFor(() => expect(api.searchDirectory).toHaveBeenCalled())
  expect(await screen.findByRole('option', { name: /Bob/ })).toBeTruthy()
  expect(screen.queryByText(/could not|불러오지/i)).toBeNull()
  expect(api.referenceCandidates).not.toHaveBeenCalled()
})

// One side failing leaves the other, as in a Doc or a chat.
it('keeps the people when the Ticket and Doc lookup fails', async () => {
  api.searchDirectory.mockResolvedValue({ results: [{ type: 'person', person: { id: 'u2', displayName: 'Bob' } }] })
  api.referenceCandidates.mockRejectedValue(new Error('boom'))
  renderWithProviders(<Box />)
  const box = await screen.findByRole('textbox', { name: 'Text' })
  fireEvent.input(box, { target: { value: '@ab' } })
  await waitFor(() => expect(api.referenceCandidates).toHaveBeenCalled())
  expect(await screen.findByRole('option', { name: /Bob/ })).toBeTruthy()
  expect(screen.queryByText(/could not|불러오지/i)).toBeNull()
})
