import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { TriggerEditor } from './TriggerEditor'

vi.mock('../../api', () => ({ api: new Proxy({}, { get: () => vi.fn().mockResolvedValue([]) }) }))
afterEach(cleanup)

const hint = (timeZone: string | null) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <TriggerEditor workspaceId="w" projectIds={[]} timeZone={timeZone} onChange={() => undefined} trigger={{ kind: 'SCHEDULE', every: { kind: 'DAILY' }, time: '09:00', missed: 'RUN_ONCE' }} />
      </I18nProvider>
    </QueryClientProvider>,
  )
}

describe('the time zone a schedule runs in (UI-2 C-6)', () => {
  it('is not said to be UTC when none is chosen: activation asks for one', () => {
    hint(null)
    expect(screen.queryByText(/UTC/)).toBeNull()
    expect(screen.getByText('시간대를 아직 정하지 않았습니다. 설정 단계에서 고르세요')).toBeTruthy()
  })

  it('is named when one is chosen', () => {
    hint('Asia/Seoul')
    expect(screen.getByText('시간대: Asia/Seoul (설정 단계에서 변경)')).toBeTruthy()
  })
})
