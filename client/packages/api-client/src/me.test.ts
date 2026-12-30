import { describe, expect, it } from 'vitest'
import { normalizeMe } from './normalize'

describe('the signed-in person', () => {
  it('keeps the language of e-mail and push that the server says (PFI-358)', () => {
    expect(normalizeMe({ id: 'u1', notificationLocale: 'ko-KR' }).notificationLocale).toBe('ko-KR')
    expect(normalizeMe({ id: 'u1' }).notificationLocale).toBeUndefined()
  })
})
