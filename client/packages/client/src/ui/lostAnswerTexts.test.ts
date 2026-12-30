import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

// PFI-323: a text that says a write failed is true only when the server refused it. Where a screen uses one, the same line asks
// `noAnswer` first. One check over every screen, read from the source, as for the failed reads (failedReads.test.ts).

const root = fileURLToPath(new URL('..', import.meta.url))
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name)
  if (statSync(path).isDirectory()) return files(path)
  return /\.tsx?$/.test(name) && !/\.test\.|essages/.test(name) && !path.includes('/i18n/') ? [path] : []
})
const FAILED = [
  'work.move.error', 'work.create.error', 'work.children.existing.error', 'work.attachments.removeError', 'work.watchers.error.generic', 'work.mirror.error.generic',
  'archive.error.generic', 'labelGroups.conflict.failed', 'timeline.saveError', 'automation.error.generic', 'automation.run.failed', 'planning.archive.error',
  'templates.error.save', 'admin.actionError', 'admin.ticketFields.error', 'permissions.accessError', 'permissions.error', 'permissions.fromTeam.changeFailed',
  'reminder.error', 'inbox.error', 'pins.error', 'push.error', 'saved.order.error', 'saved.folders.moveError', 'saved.folders.deleteError',
  'recent.removeFailed', 'recent.clearFailed', 'recent.resumeFailed', 'recentSettings.saveFailed', 'appearance.language.failed',
  'work.create.announcementFailed', 'docs.layout.error', 'docs.home.recent.clearFailed', 'docs.tree.error', 'orgEdit.reason.generic',
]
/** Lines that only ask to see something, or to sign in: nothing is changed that the person could make twice. */
const NOT_A_WRITE = [
  'modules/automation/RuleBuilder.tsx: closed ?', 'modules/automation/RuleBuilder.tsx: failure(caught,',
  'modules/work/ArchivedTickets.tsx: archive.refetch', 'modules/recent/RecentSettings.tsx: latestChoice',
  'modules/conversations/Timeline.tsx: else setError(', 'modules/conversations/ThreadPanel.tsx: else setError(',
  'modules/identity/LoginForm.tsx: else setError(', 'modules/identity/reauth.tsx: setError(',
]
/** Lines reached only when the server answered: the branch above them asked `noAnswer`. */
const ASKED_BEFORE = [
  'modules/work/MoveTicketDialog.tsx: const errorKey', 'modules/work/TicketPanel.tsx: case', 'modules/work/TicketTemplatesCard.tsx: return', 'pages/AccountPage.tsx: \'validation\'',
  'shell/create.tsx: isNotFound(result.error)', 'shell/create.tsx: isNotFound(caught)',
]

it('says that a write failed only where a lost answer is told apart', () => {
  const claims = files(root).flatMap((path) => readFileSync(path, 'utf8').split('\n').flatMap((line, index) => {
    const name = relative(root, path)
    const claim = FAILED.some((key) => line.includes(`'${key}'`)) || (/set\w*(Error|Note|Notice)\(/.test(line) && line.includes("t('error.generic'"))
    const typed = /useState<|\?: '|: '[^']*' \| '|\| '[^']*' = '/.test(line)
    const known = line.includes('<QueryError') || [...NOT_A_WRITE, ...ASKED_BEFORE].some((entry) => entry.startsWith(`${name}: `) && line.includes(entry.slice(name.length + 2)))
    return claim && !typed && !known && !line.includes('noAnswer') ? [`${name}:${String(index + 1)} ${line.trim()}`] : []
  }))
  expect(claims).toEqual([])
})
