import type { ConsentView } from '@penfii/api-client'

/**
 * How the consent page groups and explains the scopes a connection request asks for. The server decides
 * what each scope is (`change`, `highRisk`) and what was requested; this only arranges it for the person:
 *
 *  - reading: every requested scope that changes nothing. Checked when the page opens.
 *  - changes: every requested scope that changes data and is not high-risk. Unchecked when the page opens.
 *  - high-risk (`*:manage`, `*:delete`): never part of a group, chosen one by one. Unchecked.
 *
 * A group is only a way to tick its requested members together; it never adds a scope that was not asked for.
 */

export type ConsentScope = ConsentView['scopes'][number]

/** The scopes this page has words for, in the server registry's order. */
export const KNOWN_SCOPES = [
  'workspace:read', 'workspace:write', 'member:read', 'member:write', 'search:read', 'ticket:read', 'ticket:write',
  'project:read', 'project:write', 'project:manage', 'doc:read', 'doc:write', 'doc:delete', 'conversation:read',
  'conversation:write', 'file:read', 'file:write', 'plan:read', 'plan:write', 'personal:read', 'personal:write',
  'team:write', 'admin:read',
] as const

export type KnownScope = (typeof KNOWN_SCOPES)[number]

export function isKnownScope(scope: string): scope is KnownScope {
  return (KNOWN_SCOPES as readonly string[]).includes(scope)
}

export type ConsentGroups = { reading: ConsentScope[]; changes: ConsentScope[]; risky: ConsentScope[] }

export function groupScopes(scopes: readonly ConsentScope[]): ConsentGroups {
  return {
    reading: scopes.filter((scope) => !scope.highRisk && !scope.change),
    changes: scopes.filter((scope) => !scope.highRisk && scope.change),
    risky: scopes.filter((scope) => scope.highRisk),
  }
}

/** What is checked when the page opens: reading only. Changing data and high-risk scopes are the person's explicit choice. */
export function defaultSelection(scopes: readonly ConsentScope[]): Set<string> {
  return new Set(groupScopes(scopes).reading.map((scope) => scope.scope))
}

/**
 * The server's rule of what a granted set allows: `manage ⊇ write ⊇ read` inside one domain, `delete` implies
 * nothing. The page uses it only to explain what a choice includes; the server applies its own copy on every call.
 */
export function grants(have: readonly string[], needed: string): boolean {
  if (have.includes(needed)) return true
  const [domain, intent] = needed.split(':')
  if (!domain || !intent) return false
  const stronger = intent === 'read' ? ['write', 'manage'] : intent === 'write' ? ['manage'] : []
  return stronger.some((other) => have.includes(`${domain}:${other}`))
}

/**
 * The registered scopes `scope` includes besides itself, in registry order (`project:manage` → read, write). Only
 * scopes that exist are named: `team:write` includes no `team:read`, because there is none.
 */
export function includedBy(scope: string): KnownScope[] {
  return KNOWN_SCOPES.filter((other) => other !== scope && grants([scope], other))
}

/** The checked scope that includes `scope` although `scope` itself is not checked (the strongest one), if any. */
export function coveringChoice(scope: string, selected: ReadonlySet<string>): string | null {
  if (selected.has(scope)) return null
  const covering = [...selected].filter((other) => other !== scope && grants([other], scope))
  return covering.find((other) => other.endsWith(':manage')) ?? covering[0] ?? null
}

/**
 * For the line under the summary: every checked scope that includes others, with what it includes. Counted
 * whether or not the included scopes were requested or are checked: `ticket:write` alone still reads tickets.
 */
export function inclusions(selected: readonly string[]): { scope: string; includes: KnownScope[] }[] {
  return selected.map((scope) => ({ scope, includes: includedBy(scope) })).filter((entry) => entry.includes.length > 0)
}

export type GroupState = 'all' | 'some' | 'none'

export function groupState(members: readonly ConsentScope[], selected: ReadonlySet<string>): GroupState {
  const checked = members.filter((member) => selected.has(member.scope)).length
  if (checked === 0) return 'none'
  return checked === members.length ? 'all' : 'some'
}

/** A click on a group's box: all of its requested members when some or none were checked, none when all were. */
export function toggleGroup(members: readonly ConsentScope[], selected: ReadonlySet<string>): Set<string> {
  const next = new Set(selected)
  const on = groupState(members, selected) !== 'all'
  for (const member of members) {
    if (on) next.add(member.scope)
    else next.delete(member.scope)
  }
  return next
}

export function toggleScope(scope: string, selected: ReadonlySet<string>): Set<string> {
  const next = new Set(selected)
  if (next.has(scope)) next.delete(scope)
  else next.add(scope)
  return next
}

/** What is about to be granted, by kind. Only explicitly checked scopes count. */
export function countSelection(scopes: readonly ConsentScope[], selected: ReadonlySet<string>) {
  const groups = groupScopes(scopes)
  const count = (members: ConsentScope[]) => members.filter((member) => selected.has(member.scope)).length
  const reading = count(groups.reading)
  const changes = count(groups.changes)
  const risky = count(groups.risky)
  return { total: reading + changes + risky, reading, changes, risky }
}

/** The checked scopes in the order the request lists them, and only those it lists. */
export function chosenScopes(scopes: readonly ConsentScope[], selected: ReadonlySet<string>): string[] {
  return scopes.map((scope) => scope.scope).filter((scope) => selected.has(scope))
}
