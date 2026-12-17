import { act, cleanup, render } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const notice = vi.hoisted(() => ({ notify: vi.fn() }))
vi.mock('../design/notices', () => notice)

const heard = vi.hoisted(() => ({ handler: null as null | ((error: unknown) => void) }))
vi.mock('@penfii/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@penfii/api-client')>()),
  setRefusalHandler: (handler: null | ((error: unknown) => void)) => { heard.handler = handler },
}))

import { useRefusalNotice } from './useRefusalNotice'
import { errorText } from '../ui/errorText'

function Host() {
  useRefusalNotice()
  return null
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.setItem('penfii.locale', 'en-US')
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
  localStorage.removeItem('penfii.locale')
})

const refusal = () => new ApiError(409, 'project_archived', 'server English')

describe('the notice for a write that nobody worded (PFI-156)', () => {
  it('tells the reason in the person\'s language when no screen did', () => {
    render(<Host />)
    heard.handler?.(refusal())
    act(() => { vi.runAllTimers() })
    expect(notice.notify).toHaveBeenCalledTimes(1)
    expect(notice.notify.mock.calls[0]?.[0]).toMatchObject({ kind: 'error', message: expect.stringMatching(/Project is archived/) })
  })

  it('stays silent when the screen put the error into words itself', () => {
    render(<Host />)
    const error = refusal()
    heard.handler?.(error)
    errorText(error, 'generic')
    act(() => { vi.runAllTimers() })
    expect(notice.notify).not.toHaveBeenCalled()
  })

  it('stops listening when the app unmounts', () => {
    const view = render(<Host />)
    view.unmount()
    expect(heard.handler).toBeNull()
  })
})
