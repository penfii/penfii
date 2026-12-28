import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { TriggerEditor } from './TriggerEditor'

vi.mock('../../api', () => ({ api: new Proxy({}, { get: () => vi.fn().mockResolvedValue([]) }) }))
afterEach(cleanup)

const open = (eventKind: string) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <TriggerEditor workspaceId="w" projectIds={[]} timeZone={null} onChange={() => undefined} trigger={{ kind: 'EVENT', eventKind }} />
      </I18nProvider>
    </QueryClientProvider>,
  )
}

describe('the triggers a rule is offered (UI-2 C-20, C-21)', () => {
  it('leave out a trashed ticket, which a rule cannot act on', () => {
    open('ticket.updated')
    expect(screen.getAllByRole<HTMLOptionElement>('option').map((option) => option.value)).not.toContain('ticket.trashed')
  })

  it('say of a saved rule on a trashed ticket that it runs no step', () => {
    open('ticket.trashed')
    expect(screen.getByRole<HTMLOptionElement>('option', { name: '티켓이 휴지통에 가면' }).selected).toBe(true)
    expect(screen.getByText(/한 단계도 실행되지 않습니다/)).toBeTruthy()
  })

  it('show what a saved rule waits for, in words', () => {
    open('sprint.closed')
    expect(screen.getByRole<HTMLOptionElement>('option', { name: '스프린트를 마치면' }).selected).toBe(true)
  })

  it('offer no condition on ticket fields for a Sprint event', () => {
    open('sprint.started')
    expect(screen.getByRole<HTMLOptionElement>('option', { name: '스프린트가 시작되면' }).selected).toBe(true)
    expect(screen.queryByRole('button', { name: '조건 추가' })).toBeNull()
    expect(screen.getByText(/티켓 필드 조건은 맞지 않습니다/)).toBeTruthy()
  })
})
