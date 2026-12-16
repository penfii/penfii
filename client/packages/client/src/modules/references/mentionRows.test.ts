// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { ReferenceCandidate } from '@penfii/contracts'

const api = vi.hoisted(() => ({ searchDirectory: vi.fn(), referenceCandidates: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { mentionProvider } from '../docs/markdownProviders'
import { objectRows, withWriter } from './mentionRows'

const labels = { restricted: '공유 제한', self: '(나)', locale: 'ko' }
const writer = { id: 'me', displayName: '정유나', username: 'yuna' }
const doc = (id: string, title: string, context: string | null, updatedAt: string | null = null): ReferenceCandidate =>
  ({ kind: 'DOC', id, title, key: null, context, status: null, restricted: false, updatedAt })

describe('one row design for @ (area 3 items 3, 5 and 6)', () => {
  it('offers the writer after the others, marked, only when what was typed fits', () => {
    const others = [{ kind: 'USER' as const, id: 'so', label: '정소연', name: '정소연' }]
    expect(withWriter(others, writer, '정', labels).map((r) => [r.label, r.sublabel])).toEqual([['정소연', undefined], ['정유나', '(나)']])
    expect(withWriter([], writer, 'yu', labels).map((r) => r.id)).toEqual(['me'])
    expect(withWriter(others, writer, '한', labels)).toBe(others)
    // Never twice, and nothing without a signed-in person.
    expect(withWriter([{ kind: 'USER', id: 'me', label: '정유나', name: '정유나' }], writer, '정', labels)).toHaveLength(1)
    expect(withWriter(others, null, '정', labels)).toBe(others)
  })

  it('a Ticket says its key and Project; a Doc its place, and the date only when two rows would read the same', () => {
    const rows = objectRows([
      { kind: 'TICKET', id: 't', title: '히어로 문구', key: 'WEB-64', context: 'Global Website', status: 'Done', restricted: false, updatedAt: null },
      doc('a', '회의록', 'Global Website', '2026-12-04T01:00:00Z'),
      doc('b', '회의록', 'Global Website', '2026-12-11T01:00:00Z'),
      doc('c', '회의록', '모바일 앱', '2026-12-11T01:00:00Z'),
      doc('d', '핸드북', null),
    ], labels)
    expect(rows[0]).toMatchObject({ label: '히어로 문구', name: 'WEB-64 히어로 문구', sublabel: 'WEB-64 · Global Website' })
    expect(rows[1].sublabel).toMatch(/^Global Website · .+/)
    expect(rows[2].sublabel).toMatch(/^Global Website · .+/)
    expect(rows[1].sublabel).not.toBe(rows[2].sublabel)
    expect(rows[3].sublabel).toBe('모바일 앱')
    expect(rows[4].sublabel).toBeUndefined()
  })

  it('a Doc @ list: no workspace name on people, the writer last, Docs with their place', async () => {
    api.searchDirectory.mockResolvedValue({ results: [
      { type: 'person', person: { id: 'so', displayName: '정소연', username: null, organizationName: '새벽네트웍스' } },
    ] })
    api.referenceCandidates.mockResolvedValue({ tickets: [], moreTickets: false, docs: [doc('x', '정기 점검', 'Ops')], moreDocs: false })
    const found = await mentionProvider('w', labels, writer).search('정', new AbortController().signal)
    expect(found.map((r) => [r.kind, r.label, r.sublabel])).toEqual([
      ['USER', '정소연', undefined],
      ['USER', '정유나', '(나)'],
      ['DOC', '정기 점검', 'Ops'],
    ])
    expect(JSON.stringify(found)).not.toContain('새벽네트웍스')
  })
})
