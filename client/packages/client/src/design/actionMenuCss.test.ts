import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-2 R-15: an admin's menu of a member holds "Remove" alone, and had a dividing line above it with nothing to divide.
describe('a destructive item that opens its menu', () => {
  it('has no dividing line above it', () => {
    const css = readFileSync(join(__dirname, 'system.css'), 'utf8')
    expect(css).toMatch(/\.action-menu-item\.danger:first-child \{[^}]*border-top: 0;[^}]*margin-top: 0/)
  })
})
