import { describe, expect, it, vi } from 'vitest'
import type { Message, Ticket } from '@penfii/contracts'
import { announceTicket, prefillFromMessage } from './fromChat'

const api = vi.hoisted(() => ({ sendMessage: vi.fn() }))
vi.mock('../../api', () => ({ api }))

function message(bodyMd: string): Message {
  return { id: 'm', bodyMd } as Message
}

describe('a Ticket started from a message', () => {
  it('takes the message text as it is, and quotes it in the description (CA-18)', async () => {
    expect(await prefillFromMessage(message('배포 일정 확인'))).toEqual({ title: '배포 일정 확인', descriptionMd: '> 배포 일정 확인' })
  })

  it('uses a plain first line for title and retains Markdown in the description', async () => {
    const source = '## 첫 줄\n둘째 **줄**  \n'
    expect(await prefillFromMessage(message(source))).toEqual({ title: '첫 줄', descriptionMd: '> ## 첫 줄\n> 둘째 **줄**' })
  })

  it('cuts a long first line and leaves bound files and restricted tokens in the source message', async () => {
    const long = 'a'.repeat(200)
    const cut = await prefillFromMessage(message(long))
    expect(cut.title.length).toBe(120)
    expect(cut.descriptionMd).toBe(`> ${long}`)
    const id = '11111111-1111-1111-1111-111111111111'
    const text = `Report\n![photo](penfii:file/${id}) [restricted](penfii:restricted/opaque-1)`
    expect(await prefillFromMessage(message(text))).toEqual({ title: 'Report', descriptionMd: '> Report\n> photo' })
  })

  it('keeps the formatting of a message that holds a file and takes out only the bound links', async () => {
    const id = '11111111-1111-1111-1111-111111111111'
    const text = [
      '**Release** check',
      '',
      '| step | state |',
      '| --- | --- |',
      '| build | ok |',
      '',
      '```sh',
      'make ci',
      '```',
      `See [report_v2.pdf](penfii:file/${id}) and [restricted](penfii:restricted/opaque-1), then [log][f].`,
      '',
      `[f]: penfii:file/${id}`,
    ].join('\n')
    const prefill = await prefillFromMessage(message(text))
    expect(prefill.title).toBe('Release check')
    expect(prefill.descriptionMd).toBe([
      '> **Release** check', '>', '> | step | state |', '> | --- | --- |', '> | build | ok |', '>', '> ```sh', '> make ci', '> ```',
      '> See report\\_v2.pdf and , then log.',
    ].join('\n'))
    expect(prefill.descriptionMd).not.toContain(id)
    expect(prefill.descriptionMd).not.toContain('opaque-1')
  })

  it('shows a mention by name in the title and keeps the link in the description', async () => {
    const id = '11111111-1111-1111-1111-111111111111'
    const mention = await prefillFromMessage(message(`cc [@](penfii:user/${id})\nmore`), { [id]: 'Kim' })
    expect(mention.title).toBe('cc @Kim')
    expect(mention.descriptionMd).toBe(`> cc [@](penfii:user/${id})\n> more`)
  })
})

describe('the notice in the thread', () => {
  it('names the Ticket by a reference (no address, key or title copied) and posts once per Ticket', async () => {
    api.sendMessage.mockResolvedValue({})
    const ticket = { id: 't1', projectId: 'p1', key: 'SEC-9', title: 'Secret plan' } as Ticket
    const source = { conversationId: 'c1', messageId: 'm1', threadRootId: 'r1' }
    await announceTicket(source, ticket, 'Made a Ticket:')
    await announceTicket(source, ticket, 'Made a Ticket:')
    const [first, second] = api.sendMessage.mock.calls
    expect(first?.[0]).toBe('c1')
    expect(first?.[1]).toMatchObject({ threadRootId: 'r1', replyToId: null })
    const text = first?.[1].bodyMd
    expect(text).not.toContain('SEC-9')
    expect(text).not.toContain('Secret plan')
    expect(text).toBe('Made a Ticket: [#](penfii:ticket/t1)')
    // The same Idempotency-Key for a retry: the server answers it with the first notice.
    expect(first?.[2]).toBe(second?.[2])
  })
})
