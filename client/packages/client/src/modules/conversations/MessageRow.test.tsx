import { fireEvent, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@penfii/contracts'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { MessageRow } from './MessageRow'

// What the screen asks the server and the test does not care about is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({ me: vi.fn(), serverInfo: vi.fn() }))
vi.mock('../../api', () => ({ api }))
beforeEach(() => {
  // jsdom has no scrollIntoView; the hover menu and the edit form ask for it.
  Element.prototype.scrollIntoView = vi.fn()
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
})

function message(patch: Partial<Message>): Message {
  return {
    id: 'm1',
    conversationId: 'c1',
    streamSeq: 2,
    authorId: 'u1',
    authorDisplayName: 'Alice',
    authorKind: 'HUMAN',
    threadRootId: null,
    replyToId: null,
    version: 1,
    bodyMd: 'hello',
    deleted: false,
    createdAt: '2026-11-05T02:00:00Z',
    editedAt: null,
    replyCount: 0,
    reactions: [],
    attachments: [],
    ...patch,
  } as Message
}

function row(patch: Partial<Message>, compact: boolean) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <I18nProvider>
          <MessageRow
            message={message(patch)}
            currentUserId="u1"
            names={{}}
            scrollRoot={null}
            onVisible={() => undefined}
            onMessage={() => undefined}
            onNotFound={() => undefined}
            onManualUnread={() => undefined}
            compact={compact}
          />
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('the edited marker', () => {
  it('shows on a grouped message, which has no header to carry it', () => {
    const view = row({ editedAt: '2026-11-05T02:01:00Z', version: 2 }, true)
    expect(view.container.querySelector('.message-meta')).toBeNull()
    expect(view.container.querySelectorAll('.edited-link')).toHaveLength(1)
  })

  it('shows once in the header of a message that starts a group', () => {
    const view = row({ editedAt: '2026-11-05T02:01:00Z', version: 2 }, false)
    expect(view.container.querySelectorAll('.message-meta .edited-link')).toHaveLength(1)
    expect(view.container.querySelectorAll('.edited-link')).toHaveLength(1)
  })

  it('is a history link for the author only, because the server refuses everyone else', () => {
    const own = row({ editedAt: '2026-11-05T02:01:00Z', version: 2 }, true)
    expect(own.container.querySelector('button.edited-link')).not.toBeNull()
    own.unmount()
    const other = row({ editedAt: '2026-11-05T02:01:00Z', version: 2, authorId: 'u2' }, true)
    expect(other.container.querySelector('button.edited-link')).toBeNull()
    expect(other.container.querySelector('span.edited-link')?.textContent).toBe('edited')
  })

  it('is absent from a message that was never edited or was deleted', () => {
    expect(row({}, true).container.querySelector('.edited-link')).toBeNull()
    expect(
      row({ editedAt: '2026-11-05T02:01:00Z', deleted: true, bodyMd: null }, true).container.querySelector('.edited-link'),
    ).toBeNull()
  })
})

describe('a file link while the message is edited', () => {
  const FILE_ID = '0a1b2c3d-0000-4000-8000-00000000f11e'
  const ATTACHMENT_ID = '0a1b2c3d-0000-4000-8000-00000000a77a'
  it('is previewed through the message\'s own attachment', async () => {
    const view = row({
      bodyMd: `see [report](penfii:file/${FILE_ID})`,
      attachments: [{ id: ATTACHMENT_ID, fileId: FILE_ID, filename: 'report.pdf', byteSize: 2048, mime: 'application/pdf', state: 'AVAILABLE' }],
    }, false)
    fireEvent.click(view.getAllByRole('button', { name: 'Message actions' })[0])
    fireEvent.click(view.getByRole('menuitem', { name: 'Edit' }))
    fireEvent.click(view.getByRole('button', { name: 'Format' })); fireEvent.click(view.getByRole('tab', { name: 'Preview' }))
    const preview = () => view.container.querySelector('.md-preview .md-body a')
    await waitFor(() => expect(preview()).not.toBeNull())
    expect(preview()!.getAttribute('href')).toBe(`/v1/attachments/${ATTACHMENT_ID}/content`)
    expect(view.container.innerHTML).not.toContain(`/v1/files/${FILE_ID}`)
  })
})

describe('a message from a webhook (M50)', () => {
  it('carries the Integration mark and a picture that is not a person\'s, even under a person\'s name', () => {
    const view = row({ authorId: 'hook', authorDisplayName: 'Alice', authorKind: 'INTEGRATION' }, false)
    expect(view.getByText('Integration').getAttribute('title')).toMatch(/webhook/)
    expect(view.container.querySelector('.integration-avatar')).not.toBeNull()
    expect(view.container.querySelector('.message-gutter')?.textContent).toBe('')
  })

  it('is not marked when a person wrote it', () => {
    const view = row({}, false)
    expect(view.queryByText('Integration')).toBeNull()
    expect(view.container.querySelector('.integration-avatar')).toBeNull()
  })
})

describe('deleting a message (PFI-266)', () => {
  it.each([
    ['without files', [], 'Delete this message?'],
    ['with files', [{ id: 'a1', fileId: 'f1', filename: 'a.txt', byteSize: 1, mime: 'text/plain', state: 'AVAILABLE' }], 'Delete this message and its files? This cannot be undone.'],
  ])('asks first, %s', async (_name, attachments, question) => {
    const view = row({ attachments: attachments as Message['attachments'] }, false)
    fireEvent.click((await view.findAllByRole('button', { name: 'Message actions' }))[0])
    fireEvent.click(await view.findByRole('menuitem', { name: 'Delete' }))
    await waitFor(() => expect(document.body.textContent).toContain(question))
  })
})
