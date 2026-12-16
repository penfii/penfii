// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ searchDirectory: vi.fn(), referenceCandidates: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { mentionProvider } from '../docs/markdownProviders'
import { withRestrictedMark } from './candidates'

describe('SI-17: one rule for linking a RESTRICTED Doc the writer may read', () => {
  it('offers it, marked, and leaves other objects as they are', () => {
    expect(withRestrictedMark({ restricted: true }, 'Docs', 'Shared with chosen people')).toBe('Shared with chosen people · Docs')
    expect(withRestrictedMark({ restricted: true }, undefined, 'Shared with chosen people')).toBe('Shared with chosen people')
    expect(withRestrictedMark({ restricted: false }, 'PAY-1', 'Shared with chosen people')).toBe('PAY-1')
  })

  it('is offered by @ in a Doc with the mark', async () => {
    api.searchDirectory.mockResolvedValue({ results: [] })
    api.referenceCandidates.mockResolvedValue({
      tickets: [],
      moreTickets: false,
      docs: [{ kind: 'DOC', id: 'd1', title: 'SIZEBRA memo', key: null, context: null, status: null, restricted: true }],
      moreDocs: false,
    })
    const found = await mentionProvider('w', { restricted: '공유 제한', self: '(나)', locale: 'ko' }).search('SIZEBRA', new AbortController().signal, 'DOC')
    expect(found).toEqual([expect.objectContaining({ kind: 'DOC', id: 'd1', label: 'SIZEBRA memo', sublabel: '공유 제한' })])
  })
})
