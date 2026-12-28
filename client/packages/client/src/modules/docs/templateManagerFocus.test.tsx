import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

const template = { id: 't1', name: 'Minutes', createdBy: 'u', version: 1, contentMd: 'body' }
const api = vi.hoisted(() => ({ getDocTemplates: vi.fn(), getDocTemplate: vi.fn(), me: vi.fn(), getSpace: vi.fn() }))
vi.mock('../../api', () => ({ api }))
vi.mock('../identity/useSession', () => ({ useSession: () => ({ data: { id: 'u' } }) }))
vi.mock('../spaces/useWorkspaceRole', () => ({ useWorkspaceRole: () => 'MEMBER' }))
vi.mock('./DocEditor', () => ({ default: () => <textarea aria-label="Template content" /> }))

import { I18nProvider } from '../../i18n/I18nProvider'
import { TemplateManager } from './TemplateManager'

afterEach(cleanup)

describe('the template manager by keyboard', () => {
  it('moves to the name when a template is edited, and back to its Edit button afterwards', async () => {
    api.getDocTemplates.mockResolvedValue([template])
    api.getDocTemplate.mockResolvedValue(template)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><I18nProvider><MemoryRouter>
      <TemplateManager workspaceId="w" open onClose={() => undefined} onUse={() => undefined} />
    </MemoryRouter></I18nProvider></QueryClientProvider>)
    await waitFor(() => expect(document.querySelector('[data-edit]')).toBeTruthy())
    const editButton = () => document.querySelector<HTMLButtonElement>('[data-edit]')!
    await act(async () => { editButton().focus(); fireEvent.click(editButton()) })
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('.doc-template-edit input')))
    await act(async () => { fireEvent.click(document.querySelector<HTMLButtonElement>('.doc-template-edit .dialog-actions button')!) })
    await waitFor(() => expect(document.activeElement).toBe(editButton()))
  })
})
