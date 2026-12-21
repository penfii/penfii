import { describe, expect, it } from 'vitest'
import { filterTokens, hasFreeText, hasToken, isFilterToken, onlyFilters, replaceToken, searchWithKind, setKey, toggleToken, tokens, valueOf, withoutFilters } from './searchQuery'

describe('search text helpers', () => {
  it('keeps quoted values together', () => {
    expect(tokens('배포 in:"my room" "release notes"')).toEqual(['배포', 'in:"my room"', '"release notes"'])
  })
  it('toggles a chip token on and off without touching the words', () => {
    const on = toggleToken('배포', 'assignee:me')
    expect(on).toBe('배포 assignee:me')
    expect(hasToken(on, 'ASSIGNEE:me')).toBe(true)
    expect(toggleToken(on, 'assignee:me')).toBe('배포')
  })
  it('sets one value per key', () => {
    expect(setKey('a status:done b', 'status', 'in-progress')).toBe('a b status:in-progress')
    expect(setKey('a status:done', 'status', null)).toBe('a')
    expect(valueOf('x project:PEN', 'project')).toBe('PEN')
    expect(setKey('x', 'in', 'my room')).toBe('x in:"my room"')
  })
  it('replaces an ambiguous token with its id', () => {
    expect(replaceToken('from:kim a', 'from:kim', 'from:7d0e')).toBe('from:7d0e a')
  })

  it('knows which tokens are filters, and leaves quoted literals and unknown keys alone', () => {
    for (const token of ['status:done', 'Assignee:me', 'project:PFI', 'in:"my room"', 'has:file', 'before:2026-01-01']) expect(isFilterToken(token)).toBe(true)
    for (const token of ['"status:done"', 'foo:bar', '-from:me', 'FDS-045', 'http://x', '12:30']) expect(isFilterToken(token)).toBe(false)
  })
  it('resets the filters and keeps the free text, the quoted literals and the unknown words', () => {
    const q = 'FDS 045 "status:done" foo:bar status:done in:"my room" 배포'
    expect(withoutFilters(q)).toBe('FDS 045 "status:done" foo:bar 배포')
    expect(filterTokens(q)).toEqual(['status:done', 'in:"my room"'])
    expect(withoutFilters('status:done')).toBe('')
  })
  it('clears the search and keeps the filters', () => {
    const q = 'FDS 045 "a b" status:done project:PFI'
    expect(onlyFilters(q)).toBe('status:done project:PFI')
    expect(hasFreeText(q)).toBe(true)
    expect(hasFreeText('status:done assignee:me')).toBe(false)
    expect(hasFreeText('')).toBe(false)
  })
  it('keeps the text, the state and the archived choice when only the kind changes', () => {
    const from = new URLSearchParams('q=fds%20045&tab=ticket&state=s1&archived=1&cursor=x')
    expect(searchWithKind(from, 'doc')).toBe('tab=doc&q=fds%20045&state=s1&archived=1')
    expect(searchWithKind(new URLSearchParams(), 'all')).toBe('tab=all')
  })
})
