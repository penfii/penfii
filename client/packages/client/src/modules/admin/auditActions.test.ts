import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { auditScreenKo } from './auditScreenMessages'
import { auditScreenEn } from './auditScreenMessages.en'

// The scanner: the audit actions the server can write, read from its source. The server has no list of them (each audit call
// passes a literal), so the three ways an action reaches the audit table are read: the arguments of an `audit…(…)` call, an
// `action_code:` field of an audit row, and the literal of an `INSERT INTO audit_entries … VALUES (…)` statement.

const ACTION = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/

function rustFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'tests' || name === 'target' ? [] : rustFiles(path)
    return name.endsWith('.rs') && !name.startsWith('test') ? [path] : []
  })
}

/** The text between the parenthesis at `open` and its partner (strings and raw SQL included). */
function balanced(text: string, open: number): string {
  let depth = 0
  let inString = false
  for (let i = open; i < text.length; i++) {
    const char = text[i]!
    if (inString) {
      if (char === '\\') i++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '(') depth++
    else if (char === ')' && --depth === 0) return text.slice(open + 1, i)
  }
  return text.slice(open + 1)
}

function serverAuditActions(serverCrates: string): string[] {
  const found = new Set<string>()
  const take = (literal: string | undefined) => { if (literal && ACTION.test(literal)) found.add(literal) }
  for (const file of rustFiles(serverCrates)) {
    if (file.includes('/mcp/')) continue // tool names, not audit rows
    const text = readFileSync(file, 'utf8')
    for (const call of text.matchAll(/\b(?!fn\b)\w*audit\w*\s*\(/g)) {
      if (/\bfn\s+$/.test(text.slice(Math.max(0, call.index - 4), call.index))) continue
      for (const literal of balanced(text, call.index + call[0].length - 1).matchAll(/"([a-z0-9_.]+)"/g)) take(literal[1])
    }
    for (const field of text.matchAll(/\baction_code\s*:\s*"([a-z0-9_.]+)"/g)) take(field[1])
    for (const insert of text.matchAll(/INSERT INTO (?:penfii\.)?audit_entries[\s\S]{0,700}?VALUES\s*\(([\s\S]{0,300}?)\)/g)) {
      for (const literal of insert[1]!.matchAll(/'([a-z0-9_.]+)'/g)) take(literal[1])
    }
  }
  return [...found].sort()
}

// QA1-E2E-006: the audit list showed raw ids (`project.team_linked`) for actions it had no words for. Every action the server can
// write has a label in both languages; an action added to the server without one fails here. (An unknown action from a newer
// server still shows its code in the list, by design.)
const serverCrates = fileURLToPath(new URL('../../../../../../server/crates', import.meta.url))

describe.skipIf(!existsSync(serverCrates))('audit action labels', () => {
  const actions = existsSync(serverCrates) ? serverAuditActions(serverCrates) : []
  it('reads a believable list from the server source', () => {
    expect(actions.length).toBeGreaterThan(60)
    expect(actions).toContain('project.team_linked')
    expect(actions).toContain('project.designation.set')
  })
  it.each([['ko', auditScreenKo as Record<string, string>], ['en', auditScreenEn as Record<string, string>]])('has a %s label for every audit action the server writes', (_language, catalog) => {
    const missing = actions.filter((action) => !catalog[`admin.audit.action.${action}`])
    expect(missing, `add 'admin.audit.action.<action>' to modules/admin/auditScreenMessages.ts and auditScreenMessages.en.ts for: ${missing.join(', ')}`).toEqual([])
  })
})
