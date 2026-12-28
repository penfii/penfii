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

const cases: Array<[string, unknown, RegExp | null]> = [
  ['the database is unavailable', new ApiError(503, 'db_unavailable', 'x'), /데이터베이스를 쓸 수 없습니다/],
  ['the server does not answer', new TypeError('Failed to fetch'), /서버가 응답하지 않습니다/],
  ['a gateway answers for the server', new ApiError(502, 'x', 'x'), /서버가 응답하지 않습니다/],
  ['the message was refused', new ApiError(400, 'validation', 'x'), null],
]

describe('a send that failed says why when the server could not answer (UI-1 O-10)', () => {
  it.each(cases)('%s', async (name, cause, sentence) => {
    render(<I18nProvider><Send cause={cause} place={name} /></I18nProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    await screen.findByText('보내지 못했습니다')
    if (sentence) expect(screen.getByRole('alert').textContent).toMatch(sentence)
    else expect(screen.queryByRole('alert')).toBeNull()
  })
})
