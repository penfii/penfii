// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { SELECTION_MAX_AGE_MS, canRestore, dropSelection, saveSelection, selectionFor, selectionWaiting, type SavedSelection } from './consentSelection'
import { adoptUser, purgeUserStorage } from './userBoundary'

const now = Date.parse('2026-11-30T10:00:00Z')

const saved: SavedSelection = {
  requestId: 'r1',
  userId: 'u1',
  clientId: 'https://app.example/c.json',
  scopes: ['workspace:read', 'doc:delete'],
  savedAt: now - 60_000,
  reason: 'provider',
  reauthBefore: '2026-11-30T09:00:00Z',
  reauthKnown: true,
}

const context = {
  requestId: 'r1',
  userId: 'u1',
  clientId: 'https://app.example/c.json',
  expiresAt: '2026-11-30T10:05:00Z',
  currentReauthAt: '2026-11-30T09:59:30Z',
  now,
}

afterEach(() => {
  sessionStorage.clear()
  localStorage.clear()
})

describe('the kept consent choice', () => {
  it('is restored only for the same request, person and app, while open and recent, after a newer proof', () => {
    expect(canRestore(saved, context)).toBe(true)
    expect(canRestore(saved, { ...context, requestId: 'r2' })).toBe(false)
    expect(canRestore(saved, { ...context, userId: 'u2' })).toBe(false)
    expect(canRestore(saved, { ...context, clientId: 'https://other.example/c.json' })).toBe(false)
    expect(canRestore(saved, { ...context, expiresAt: '2026-11-30T09:59:59Z' })).toBe(false)
    expect(canRestore(saved, { ...context, now: saved.savedAt + SELECTION_MAX_AGE_MS + 1 })).toBe(false)
    // The session did not prove itself again (a provider that was cancelled or failed), or nobody can say.
    expect(canRestore(saved, { ...context, currentReauthAt: saved.reauthBefore })).toBe(false)
    expect(canRestore(saved, { ...context, currentReauthAt: null })).toBe(false)
    // Without the earlier value the proof must come after the choice was kept.
    const unknown = { ...saved, reauthBefore: null, reauthKnown: false }
    expect(canRestore(unknown, context)).toBe(true)
    expect(canRestore(unknown, { ...context, currentReauthAt: '2026-11-30T09:58:00Z' })).toBe(false)
  })

  it('keeps nothing but the request, person, app and scopes, and drops a choice kept for another request', () => {
    saveSelection(saved)
    const raw = sessionStorage.getItem('penfii.consent.selection') ?? ''
    expect(Object.keys(JSON.parse(raw) as object).sort()).toEqual(['clientId', 'reason', 'reauthBefore', 'reauthKnown', 'requestId', 'savedAt', 'scopes', 'userId'])
    expect(localStorage.length).toBe(0)
    expect(selectionFor('r2')).toBeNull()
    expect(sessionStorage.getItem('penfii.consent.selection')).toBeNull()
    saveSelection(saved)
    expect(selectionFor('r1')).toEqual(saved)
    dropSelection()
    expect(selectionFor('r1')).toBeNull()
  })

  it('says a choice is waiting only while it is recent', () => {
    saveSelection({ ...saved, savedAt: now })
    expect(selectionWaiting(now + 1000)).toBe(true)
    expect(selectionWaiting(now + SELECTION_MAX_AGE_MS + 1)).toBe(false)
  })

  it('goes with the rest of the tab state when someone else signs in or the person signs out', () => {
    localStorage.setItem('penfii.lastUserId', 'u1')
    saveSelection(saved)
    adoptUser('u1')
    expect(selectionFor('r1')).not.toBeNull()
    adoptUser('u2')
    expect(selectionFor('r1')).toBeNull()
    saveSelection(saved)
    purgeUserStorage()
    expect(selectionFor('r1')).toBeNull()
  })
})
