// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'

const api = vi.hoisted(() => ({ me: vi.fn(), getDocTemplates: vi.fn(), referenceCandidates: vi.fn(), searchDirectory: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TicketMarkdownEditor } from './TicketMarkdown'
import { renderWithProviders } from '../../test/renderWithProviders'
import type { EditorContext } from '../markdown-editor/types'

function Box({ context }: { context: EditorContext }) {
  const [value, setValue] = useState('')
  return <TicketMarkdownEditor workspaceId="w1" context={context} label="Text" toolbar="full" value={value} onChange={setValue} />
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getDocTemplates.mockResolvedValue([{ id: 'tp', name: 'Bug report' }])
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

async function slashOffers(context: EditorContext): Promise<string[]> {
  renderWithProviders(<Box context={context} />)
  const box = await screen.findByRole('textbox', { name: 'Text' })
  fireEvent.input(box, { target: { value: '/templ' } })
  return screen.queryAllByRole('option').map((o) => o.textContent ?? '')
}

describe('ticket templates (area 4 item 3)', () => {
  it('are offered in a description', async () => {
    expect((await slashOffers('ticket-description')).some((o) => o.includes('Template'))).toBe(true)
  })
  it('are not offered in a comment', async () => {
    expect((await slashOffers('comment')).some((o) => o.includes('Template'))).toBe(false)
  })
})
