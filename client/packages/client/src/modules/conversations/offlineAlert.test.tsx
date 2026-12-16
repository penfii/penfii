import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { QueryWrapper } from '../../test/queryWrapper'
import { Composer } from './Composer'
import { runTrackedSend } from './sendState'
import { ApiError } from '@penfii/api-client'
import { isOfflineRefusal } from '../../app/offlineWrites'

// What the screen asks the server and the test does not care about is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({ me: vi.fn(), serverInfo: vi.fn() }))
vi.mock('../../api', () => ({ api }))
beforeEach(() => {
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
})

const OFFLINE = '오프라인이라 변경할 수 없습니다. 연결된 뒤 다시 시도해 주세요.'

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value })
}

afterEach(() => setOnLine(true))

// C-5b: offline, chat, DM and thread say so beside the box in an alert, as a Doc or a Ticket comment does; only a floating status line did.
describe('a send refused offline says so beside the box', () => {
  const composer = (offline: boolean) => (
    <QueryWrapper><I18nProvider>
      <Composer value="hello" onChange={() => undefined} onSend={vi.fn()} messageBodyMaxBytes={10_000} busy={false} label="message" workspaceId="workspace" offline={offline} />
    </I18nProvider></QueryWrapper>
  )

  it('shows the alert while offline, and it goes when the connection is back', () => {
    setOnLine(false)
    render(composer(true))
    expect(screen.getByRole('alert').textContent).toBe(OFFLINE)
    act(() => { setOnLine(true); window.dispatchEvent(new Event('online')) })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows nothing when the last send did not fail for being offline', () => {
    setOnLine(false)
    render(composer(false))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('the tracked send hands the cause on, so an offline refusal is told from a server answer', async () => {
    const refused = new ApiError(0, 'offline', 'You are offline')
    const result = await runTrackedSend({ idempotencyKey: 'k', execute: () => Promise.reject(refused), onPhase: () => undefined })
    expect(result.phase === 'failed' && isOfflineRefusal(result.cause)).toBe(true)
    const server = await runTrackedSend({ idempotencyKey: 'k', execute: () => Promise.reject(new ApiError(500, 'x', 'x')), onPhase: () => undefined })
    expect(server.phase === 'failed' && isOfflineRefusal(server.cause)).toBe(false)
  })
})
