/**
 * Every reason a spec may give `test.skip`, with what that skip means. The run summary (support/runRecord.ts) groups the
 * skips of a run by these entries, and a run that skips a test for a reason that is not listed here (or for no reason) fails:
 * a new skip is added here, in the same change, with what checks the skipped behaviour instead and what stays unchecked.
 *
 * kind:
 * - `by-design`: the test runs elsewhere in the same run (no gap, no follow-up).
 * - `engine`: the browser engine cannot do what the test needs under Playwright; the other engines run it.
 * - `profile`: the test belongs to another stack profile (`E2E_STACK_PROFILE`); a run of that profile covers it.
 * - `environment`: the stack or the settings of this run lack something (mail catcher, account, HTTPS address, token).
 *
 * `ticket` names a real follow-up only where the gap is tracked; a permanent, intentional skip has none.
 */
export type SkipKind = 'by-design' | 'engine' | 'profile' | 'environment'
export type SkipEntry = { reason: string; kind: SkipKind; coveredBy: string; gap: string; ticket?: string }

const PHONE_FIREFOX = {
  kind: 'engine',
  coveredBy: 'the same test in Chromium and WebKit (phone emulation)',
  gap: 'real Firefox for Android (touch, on-screen keyboard)',
  ticket: 'PFI-116',
} as const

const NO_KEY = 'the stack has no VAPID key (PENFII_VAPID_PRIVATE_KEY)'

export const SKIPS: readonly SkipEntry[] = [
  {
    reason: 'set E2E_MEASURE_TICKETS to the number of Tickets to measure the screens with',
    kind: 'environment',
    coveredBy: 'a run of that spec alone on a quiet machine: E2E_MEASURE_TICKETS=1000 apps/e2e/run.sh pfi326-measure; large-project.spec.ts holds the node limits',
    gap: 'no time, request size or memory is measured in the suite',
  },
  {
    reason: 'set E2E_FAULTS=1 (run.sh then stops and starts services of its stack)',
    kind: 'environment',
    coveredBy: 'a run of that spec alone: E2E_FAULTS=1 apps/e2e/run.sh pfi271-5-storage-down.spec.ts; server tests of the 503 and of doctor',
    gap: 'a stopped object store and a restarted core-api under a browser are not checked in this run',
    ticket: 'PFI-271',
  },
  {
    reason: 'it launches its own engines; it runs once, under the chromium project',
    kind: 'by-design',
    coveredBy: 'the chromium project, which drives Chromium, Firefox and WebKit people itself',
    gap: 'none',
  },
  {
    reason: 'set E2E_MULTI_USER=1 (and make the accounts) to run the multi-user tests',
    kind: 'environment',
    coveredBy: 'a run with E2E_MULTI_USER=1 (the release gate runs it)',
    gap: 'the five-person scenario is not checked in this run',
  },
  {
    reason: 'Input.imeSetComposition is a Chromium DevTools command',
    kind: 'engine',
    coveredBy: 'Chromium with DevTools IME composition',
    gap: 'native IME composition in Firefox, Safari and on phones',
    ticket: 'PFI-116',
  },
  {
    reason: 'The clipboard permissions are granted to Chromium only.',
    kind: 'engine',
    coveredBy: 'Chromium reading the clipboard after Copy message link; the unit tests of the copy and its fallback dialog; the link-opening specs, which run in all three engines',
    gap: 'the clipboard write itself in Firefox and Safari',
    ticket: 'PFI-158',
  },
  {
    reason: 'only Chromium can deliver a push to a worker on demand',
    kind: 'engine',
    coveredBy: 'Chromium with the real service worker; the unit tests of sw.js and of the sign-out and sign-in around it',
    gap: 'a push reaching the worker in Firefox and Safari',
  },
  {
    reason: 'a browser font size is set through a Chromium DevTools command',
    kind: 'engine',
    coveredBy: 'Chromium with a 24px browser font; the zoomed screen and the text spacing of the same spec, which run in all three engines; pfi094-responsive with a root font size of 200 %',
    gap: 'a browser font size setting in Firefox and Safari over the Ticket, a Doc and a chat at very large text',
    ticket: 'PFI-116',
  },
  { reason: 'Playwright does not emulate a mobile device in Firefox', ...PHONE_FIREFOX },
  {
    reason: 'the text-size preference is set for Firefox only; Chromium and WebKit use the font-size substitute of pfi094-responsive',
    kind: 'engine',
    coveredBy: 'Firefox with its own default font size at 200 %; Chromium and WebKit with the root font size set to 200 % (pfi094-responsive)',
    gap: 'a real browser text-size setting in Chromium (a seeded default size was ignored by the headless build) and in Safari',
    ticket: 'PFI-116',
  },
  { reason: 'Firefox cannot emulate a coarse pointer', ...PHONE_FIREFOX },
  {
    reason: 'the stack has a VAPID key',
    kind: 'profile',
    coveredBy: 'a run of the no-vapid profile (E2E_STACK_PROFILE=no-vapid), a real stack started without a key',
    gap: 'none when that profile is run for the change; the default profile cannot reach this state',
  },
  {
    reason: NO_KEY,
    kind: 'profile',
    coveredBy: 'the default profile (run.sh makes a key)',
    gap: 'none when the default profile is run',
  },
  {
    reason: 'this engine has no Push API here',
    kind: 'engine',
    coveredBy: 'the engines that expose the Push API to the test context',
    gap: 'the push switch in this engine; delivery through a real push service is not tested in any engine',
  },
  {
    reason: 'this engine has no Push API here (service workers are blocked in the test context)',
    kind: 'engine',
    coveredBy: 'the engines that expose the Push API to the test context',
    gap: 'the push switch in this engine; delivery through a real push service is not tested in any engine',
  },
  {
    reason: 'this engine cannot emulate forced colours',
    kind: 'engine',
    coveredBy: 'the engines that emulate forced-colors',
    gap: 'a real high-contrast mode of the operating system',
    ticket: 'PFI-116',
  },
  {
    reason: 'invitation links need an https service address that is not loopback',
    kind: 'environment',
    coveredBy: 'server tests of invitation links; the loopback dialog that says no link can be made (security-flows, settings specs)',
    gap: 'the MCP invitation link on a real https deployment',
    ticket: 'PFI-114',
  },
  {
    reason: 'needs E2E_MCP_TOKEN (a consented token of the test account) or the disposable stack of run.sh (E2E_MCP_OAUTH=1)',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh, which makes its own token',
    gap: 'MCP from the browser on a stack that is not disposable',
    ticket: 'PFI-114',
  },
  {
    reason: 'needs E2E_MCP_TOKEN (consented by the first account) or the disposable stack of run.sh (E2E_MCP_OAUTH=1)',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh, which makes its own token',
    gap: 'an agent and a person at work together on a stack that is not disposable',
    ticket: 'PFI-271',
  },
  {
    reason: 'needs E2E_MCP_TOKEN (consented by e2e-b) or the disposable stack of run.sh (E2E_MCP_OAUTH=1)',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh, which makes its own token',
    gap: 'MCP Docs on a stack that is not disposable',
    ticket: 'PFI-114',
  },
  {
    reason: 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh, where the official MCP client signs in through OAuth (pfi113 specs)',
    gap: 'the PFI-113 SDK, cross and parity specs against a stack that is not disposable',
    ticket: 'PFI-114',
  },
  {
    reason: 'set E2E_MCP_ACCESS_TTL_SECONDS (a stack of run.sh made with a short access-token lifetime)',
    kind: 'environment',
    coveredBy: 'a run of apps/e2e/run.sh with E2E_MCP_ACCESS_TTL_SECONDS=<seconds>, and the server test mcp_oauth::an_expired_access_token_is_challenged_on_discovery_and_call',
    gap: 'the real expiry of an access token against a real client is not checked in a run with the default one-hour lifetime',
  },
  {
    reason: 'needs the disposable stack with MCP sign-in',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh',
    gap: 'contrast of the consent page on a shared deployment',
  },
  {
    reason: 'set E2E_MAILPIT to the Mailpit the stack sends to',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh (its Mailpit)',
    gap: 'mail-backed flows on a stack without a mail catcher',
  },
  {
    reason: 'set E2E_EMAIL_MEMBER to an account with the MEMBER role to run this check',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh (mu-member)',
    gap: 'the MEMBER view on a stack without that account',
  },
  {
    reason: 'account A may not create a Team here',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh (account A owns the Workspace)',
    gap: 'favorite Team search on a deployment where account A is not allowed to make Teams',
  },
  {
    reason: 'needs the second Workspace that run.sh seeds (E2E_SECOND_WORKSPACE=1)',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh (seed-second-workspace.sh)',
    gap: 'links into another Workspace are not checked on an external stack',
  },
  {
    reason: 'the second test account is not a member of this workspace',
    kind: 'environment',
    coveredBy: 'the disposable stack of run.sh (both owners are seeded into one Workspace)',
    gap: 'watchers on a deployment without the second account',
  },
]

export function skipEntry(reason: string | undefined): SkipEntry | undefined {
  return reason ? SKIPS.find((entry) => entry.reason === reason) : undefined
}
