import { describe, expect, it } from 'vitest'
import {
  KNOWN_SCOPES,
  chosenScopes,
  countSelection,
  coveringChoice,
  defaultSelection,
  grants,
  groupScopes,
  groupState,
  includedBy,
  inclusions,
  toggleGroup,
  type ConsentScope,
} from './consentModel'

/** A scope as the server describes it: anything but `*:read` changes data; `*:manage` and `*:delete` are high-risk. */
function scope(name: string): ConsentScope {
  const intent = name.split(':')[1]
  return { scope: name, change: intent !== 'read', highRisk: intent === 'manage' || intent === 'delete' }
}

const everything = KNOWN_SCOPES.map(scope)

describe('consent groups', () => {
  it('put reading, changes and high-risk scopes apart, and start with reading only', () => {
    const groups = groupScopes(everything)
    expect(groups.reading.map((s) => s.scope)).toEqual(KNOWN_SCOPES.filter((s) => s.endsWith(':read')))
    expect(groups.risky.map((s) => s.scope)).toEqual(['project:manage', 'doc:delete'])
    expect(groups.changes).toHaveLength(KNOWN_SCOPES.length - groups.reading.length - 2)
    expect(groups.changes.every((s) => s.scope.endsWith(':write'))).toBe(true)
    expect([...defaultSelection(everything)]).toEqual(groups.reading.map((s) => s.scope))
  })

  it('a group box ticks only the requested members of its group and never a high-risk scope', () => {
    const requested = ['workspace:read', 'ticket:read', 'ticket:write', 'personal:write', 'doc:delete'].map(scope)
    const { changes } = groupScopes(requested)
    let selected = defaultSelection(requested)
    expect(groupState(changes, selected)).toBe('none')
    selected = toggleGroup(changes, selected)
    expect([...selected].sort()).toEqual(['personal:write', 'ticket:read', 'ticket:write', 'workspace:read'])
    expect(groupState(changes, selected)).toBe('all')
    selected.delete('ticket:write')
    expect(groupState(changes, selected)).toBe('some')
    // Some checked: the box checks all of them; all checked: it clears them.
    selected = toggleGroup(changes, selected)
    expect(groupState(changes, selected)).toBe('all')
    selected = toggleGroup(changes, selected)
    expect(groupState(changes, selected)).toBe('none')
    expect(selected.has('doc:delete')).toBe(false)
  })

  it('counts only explicitly checked scopes and posts them in request order, never one that was not requested', () => {
    const requested = ['workspace:read', 'ticket:read', 'ticket:write', 'project:manage'].map(scope)
    const selected = new Set(['project:manage', 'ticket:write', 'workspace:read', 'doc:delete'])
    expect(countSelection(requested, selected)).toEqual({ total: 3, reading: 1, changes: 1, risky: 1 })
    expect(chosenScopes(requested, selected)).toEqual(['workspace:read', 'ticket:write', 'project:manage'])
  })
})

describe('what a choice includes', () => {
  it('follows the server rule: manage ⊇ write ⊇ read inside a domain, delete implies nothing', () => {
    // The same cases as the server's own test of `grants`.
    expect(grants(['ticket:write', 'document:delete'], 'ticket:read')).toBe(true)
    expect(grants(['ticket:write', 'document:delete'], 'document:read')).toBe(false)
    expect(grants(['ticket:write', 'document:delete'], 'ticket:manage')).toBe(false)
    expect(grants(['project:manage'], 'project:write')).toBe(true)
    expect(grants(['project:manage'], 'project:read')).toBe(true)
    expect(grants(['doc:delete'], 'doc:read')).toBe(false)
    expect(grants(['doc:write'], 'ticket:read')).toBe(false)
  })

  it('names only registered scopes', () => {
    expect(includedBy('ticket:write')).toEqual(['ticket:read'])
    expect(includedBy('project:manage')).toEqual(['project:read', 'project:write'])
    expect(includedBy('doc:delete')).toEqual([])
    // There is no `team:read`: nothing to say.
    expect(includedBy('team:write')).toEqual([])
    expect(includedBy('ticket:read')).toEqual([])
  })

  it('explains an unchecked read covered by a checked write, whether or not the read was requested', () => {
    const selected = new Set(['ticket:write', 'project:manage'])
    expect(coveringChoice('ticket:read', selected)).toBe('ticket:write')
    expect(coveringChoice('project:read', new Set(['project:write', 'project:manage']))).toBe('project:manage')
    expect(coveringChoice('doc:read', selected)).toBeNull()
    expect(coveringChoice('ticket:read', new Set(['ticket:read', 'ticket:write']))).toBeNull()
    // `ticket:write` requested alone: the summary still says it reads Tickets, and the count stays one.
    expect(inclusions(['ticket:write'])).toEqual([{ scope: 'ticket:write', includes: ['ticket:read'] }])
    expect(countSelection([scope('ticket:write')], new Set(['ticket:write'])).total).toBe(1)
    expect(inclusions(['doc:delete', 'workspace:read'])).toEqual([])
  })
})
