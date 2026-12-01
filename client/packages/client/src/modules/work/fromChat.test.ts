import { describe, expect, it, vi } from 'vitest'
import type { Message, Ticket } from '@penfii/contracts'
import { announceTicket, prefillFromMessage } from './fromChat'

const api = vi.hoisted(() => ({ sendMessage: vi.fn() }))
vi.mock('../../api', () => ({ api }))

function message(text: string, extra: unknown[] = []): Message {
  return { id: 'm', body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }, ...extra] }] } } as unknown as Message
}

describe('a Ticket started from a message', () => {
  it('takes the message text as it is', () => {
    expect(prefillFromMessage(message('배포 일정 확인'), {})).toEqual({ title: '배포 일정 확인', description: '' })
  })

  it('uses the first line as the title and keeps the whole text as the description', () => {
    const body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '첫 줄' }] }, { type: 'paragraph', content: [{ type: 'text', text: '둘째 줄' }] }] }
    expect(prefillFromMessage({ id: 'm', body } as unknown as Message, {})).toEqual({ title: '첫 줄', description: '첫 줄\n둘째 줄' })
  })

  it('cuts a long first line and shows a mention by name', () => {
    const long = 'a'.repeat(200)
    const cut = prefillFromMessage(message(long), {})
    expect(cut.title.length).toBe(120)
    expect(cut.description).toBe(long)
    const id = '11111111-1111-1111-1111-111111111111'
    const mention = prefillFromMessage(message('cc ', [{ type: 'mention', attrs: { userId: id, occurrenceId: 'o' } }]), { [id]: 'Kim' })
    expect(mention.title).toBe('cc @Kim')
  })
})

describe('the notice in the thread', () => {
  it('links the Ticket by its bare address (no copied key or title) and posts once per Ticket', async () => {
    api.sendMessage.mockResolvedValue({})
    vi.stubGlobal('window', { location: { origin: 'https://penfii.test' } })
    const ticket = { id: 't1', projectId: 'p1', key: 'SEC-9', title: 'Secret plan' } as Ticket
    const source = { conversationId: 'c1', messageId: 'm1', threadRootId: 'r1' }
    await announceTicket(source, ticket, 'w1', 'Made a Ticket:')
    await announceTicket(source, ticket, 'w1', 'Made a Ticket:')
    const [first, second] = api.sendMessage.mock.calls
    const href = 'https://penfii.test/w/w1/projects/p1/work?panel=ticket:t1'
    expect(first?.[0]).toBe('c1')
    expect(first?.[1]).toMatchObject({ threadRootId: 'r1', replyToId: null })
    const text = JSON.stringify(first?.[1].body)
    expect(text).not.toContain('SEC-9')
    expect(text).not.toContain('Secret plan')
    expect(first?.[1].body.content[0].content[1]).toEqual({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] })
    // The same Idempotency-Key for a retry: the server answers it with the first notice.
    expect(first?.[2]).toBe(second?.[2])
    vi.unstubAllGlobals()
  })
})
