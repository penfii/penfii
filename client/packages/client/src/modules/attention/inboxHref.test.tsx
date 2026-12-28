import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InboxLink } from '@penfii/contracts'
import { expect, it } from 'vitest'
import { inboxHref } from './InboxPage'

// PFI-274: the Inbox and a push (core/src/push.rs, which reads the same file) must lead to the same address.
const file = JSON.parse(readFileSync(resolve(__dirname, '../../../../../../server/api/inbox-addresses.json'), 'utf8')) as {
  workspaceId: string
  cases: Array<{ name: string; link: InboxLink; address: string }>
}

it.each(file.cases)('leads to the shared address: $name', ({ link, address }) => {
  expect(inboxHref(file.workspaceId, link)).toBe(address)
})
