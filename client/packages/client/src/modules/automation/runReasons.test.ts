import { describe, expect, it } from 'vitest'
import { reasonFor } from './runReasons'

describe('run reasons (fix2)', () => {
  it('says audience_cannot_read and the assignee codes in words', () => {
    for (const code of ['audience_cannot_read', 'approver_cannot_read', 'assignee_not_member', 'assignee_not_in_project', 'assignee_no_channel_access']) {
      expect(reasonFor(code)).toEqual({ key: `automation.reason.${code}` })
    }
  })
})
