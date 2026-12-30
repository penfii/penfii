import { ApiError } from '@penfii/api-client'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { OutgoingRow } from './OutgoingRow'
import { outboundTarget, useOutboundMessage } from './useOutboundMessage'

afterEach(cleanup)

function Send({ cause, place }: { cause: unknown; place: string }) {
  const outbound = useOutboundMessage(outboundTarget('me', 'w', place, null))
  return (
    <>
      <button type="button" onClick={() => void outbound.submit('hello', { fileIds: [], replyToId: null }, () => Promise.reject(cause))}>go</button>
      {outbound.attempt ? <OutgoingRow attempt={outbound.attempt} userId="me" names={{}} onRetry={() => undefined} /> : null}
    </>
  )
}

const cases: Array<[string, unknown, boolean]> = [
  ['the database is unavailable', new ApiError(503, 'db_unavailable', 'x'), true],
  ['the server does not answer', new TypeError('Failed to fetch'), true],
  ['a gateway answers for the server', new ApiError(502, 'x', 'x'), true],
  ['the message was refused', new ApiError(400, 'validation', 'x'), false],
  ['the message never left, offline', new ApiError(0, 'offline', 'x'), false],
]

describe('a send says "not sent" only when that is known (UI-1 O-10)', () => {
  it.each(cases)('%s', async (name, cause, unknown) => {
    render(<I18nProvider><Send cause={cause} place={name} /></I18nProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    await screen.findByText(unknown ? '전달을 확인하지 못했습니다' : '보내지 못했습니다')
    if (unknown) expect(screen.getByRole('alert').textContent).toMatch(/다시 보내도 메시지가 두 번 올라가지 않습니다/)
    else expect(screen.queryByRole('alert')).toBeNull()
  })
})
