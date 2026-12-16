#!/usr/bin/env node
// Which end-to-end specs a change should run, with the reason for each (PFI-121). Advisory: it never replaces the release
// gate (the full suite in three engines) and never skips a full run by itself. A change to something every screen uses
// (access rules, migrations, the router and shell, the Markdown editor, the API client, shared UI, the test harness) or a
// path no rule knows returns FULL. Usage:
//   npm run -s select -w @penfii/e2e -- [--base <ref>] [--head <ref>] [--json] [path ...]
// Without paths it reads `git diff --name-only <base>...<head>` (default dev...HEAD) and the uncommitted changes.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = execFileSync('git', ['-C', here, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
const testsDir = join(here, 'tests')

// Paths that need no E2E: they are checked by make ci (unit, server and contract tests, lint) or change no product behaviour.
const NO_E2E = [
  [/^(docs\/|[^/]+\.md$|LICENSE$|\.github\/|\.forgejo\/|scripts\/ci\/)/, 'documentation or CI scripts (make ci)'],
  [/^server\/tests\//, 'server tests only (make ci: server-test)'],
  [/^client\/.*\.test\.tsx?$/, 'client unit tests only (make ci: client-check)'],
  [/^client\/THIRD-PARTY-NOTICES\.md$|^server\/THIRD-PARTY-NOTICES\.md$/, 'notices'],
]

// Paths every screen or every spec depends on: the whole suite, three engines.
const BROAD = [
  [/^database\/migrations\/|^server\/crates\/core\/src\/(migrate|markdown_migration|short_text_migration)\.rs$/, 'schema or data migration'],
  [/^server\/crates\/core\/src\/(access\/|visibility\.rs|project_access\.rs|project_role\.rs|restricted\.rs|scope\.rs|membership\.rs|lifecycle\.rs|events\.rs)/, 'access rules or the event stream'],
  [/^server\/crates\/http-api\/src\/(lib|extract|error|origin|ws)\.rs$|^server\/apps\/core-api\//, 'HTTP layer, sockets or the server start'],
  [/^server\/crates\/contracts\/|^server\/api\/openapi\.json$|^client\/packages\/(api-client|contracts)\//, 'API contract or client'],
  [/^client\/packages\/client\/src\/(app|shell|realtime|ui|design|i18n|markdown|mobile)\/|^client\/packages\/client\/src\/(api|queries|queryKeys|index)\.ts$|^client\/packages\/client\/src\/styles\.css$/, 'router, shell, realtime, shared UI, styles or messages (every screen)'],
  [/^client\/packages\/client\/src\/modules\/markdown-editor\//, 'Markdown editor (every text field)'],
  [/^client\/apps\/e2e\/(support\/|playwright\.config\.ts$|run\.sh$|seed[^/]*$|package\.json$)/, 'the E2E harness itself'],
  [/^docker\/|package-lock\.json$|Cargo\.lock$|^client\/apps\/web\//, 'build, images or dependencies'],
]

// Areas: changed paths -> what the specs of that area use (API paths and screens), so each pick can be explained.
const AREAS = [
  { area: 'tickets, boards, workflow, planning',
    paths: /^client\/packages\/client\/src\/(modules\/work\/|pages\/(ProjectIndex|ProjectSwitcher|ProjectsPage|projectsModel)\.tsx?$)|^server\/crates\/core\/src\/(work|planning)\/|^server\/crates\/core\/src\/(ticket_[a-z_]+|transfers|work_history|plan_fields|project_schedule|calendar|reports|ticket_key)\.rs$|^server\/crates\/http-api\/src\/routes\/(tickets?|projects?|boards?|workflows?|sprints?|plan[a-z_]*|reports?)[a-z_]*\.rs$/,
    specs: /\/v1\/(tickets|projects)\/|\/work\?|layout=board|\/sprints|createTicket|workflow/ },
  { area: 'Docs', paths: /^client\/packages\/client\/src\/modules\/docs\/|^server\/crates\/core\/src\/(docs\/|knowledge\.rs)|^server\/crates\/http-api\/src\/(knowledge\.rs|routes\/docs?[a-z_]*\.rs$)/,
    specs: /\/v1\/docs|\/docs[`'/?]|docs\/tree|createDoc|makeDoc|doc\(/ },
  { area: 'chat, channels, messages', paths: /^client\/packages\/client\/src\/(modules\/(conversations|emoji)\/|pages\/(ChatHomePage|ConversationPane|PendingDmPage)\.tsx$)|^server\/crates\/core\/src\/(conversation\/|message_view\.rs|text_edit\.rs)|^server\/crates\/http-api\/src\/routes\/(channels?|conversations?|messages?|dms?)[a-z_]*\.rs$/,
    specs: /\/v1\/(channels|conversations|messages)|\/chat[`'/?]|createChannel|sendMessage/ },
  { area: 'files and attachments', paths: /^client\/packages\/client\/src\/modules\/files\/|^server\/crates\/core\/src\/(files\/|mdfiles\.rs|ticket_files\.rs)|^server\/crates\/http-api\/src\/(ticket_files\.rs|routes\/files?[a-z_]*\.rs$)/,
    specs: /\/v1\/files|setInputFiles|attachment|upload/i },
  { area: 'automation and webhooks', paths: /^client\/packages\/client\/src\/modules\/automation\/|^server\/crates\/core\/src\/(automation\/|webhooks?\.rs|webhook_text\.rs)|^server\/crates\/http-api\/src\/routes\/(automation|webhooks?|hooks?)[a-z_]*\.rs$/,
    specs: /\/v1\/automation|webhook|\/v1\/hooks/i },
  { area: 'sign-in, accounts, invitations, OAuth', paths: /^client\/packages\/client\/src\/(modules\/identity\/|pages\/(AccountPage|ConsentPage|InvitePage|LoginPage|PasswordResetPage|ProfileSettings)\.tsx$|pages\/consent)|^server\/crates\/core\/src\/(identity\/|oauth\/|invite_link\.rs|origin\.rs|provision\.rs)|^server\/crates\/http-api\/src\/routes\/(session|auth|identity|invitations?|oauth|me)[a-z_]*\.rs$/,
    specs: /\/login|session\/|invitation|password|mfa|oauth|consent/i },
  { area: 'people, Teams, Workspace administration', paths: /^client\/packages\/client\/src\/(modules\/(people|admin|spaces)\/|pages\/(AdminPage|AllTeams|OrganizationPage|TeamRoleNote|TeamsNav|TeamsPage|WorkspacesPage|memberSearchMemory)\.tsx?$)|^server\/crates\/core\/src\/(directory\/|organization\/|team_live\.rs|admin\.rs|platform\/)|^server\/crates\/http-api\/src\/(admin\.rs|routes\/(teams?|members?|workspaces?|directory|admin|organization)[a-z_]*\.rs$)/,
    specs: /\/teams|\/members|settings\/admin|directory|person-card|\.person-/ },
  { area: 'Inbox, notifications, push', paths: /^client\/packages\/client\/src\/modules\/(attention|push)\/|^server\/crates\/core\/src\/(inbox|notify|push|reminders|preferences|watch|ticket_watchers)\.rs$|^server\/crates\/http-api\/src\/routes\/(inbox|notifications?|push|preferences)[a-z_]*\.rs$/,
    specs: /\/inbox|notification|vapid|push-subscriptions|\/later/i },
  { area: 'search', paths: /^client\/packages\/client\/src\/(search\/|modules\/search\/)|^server\/crates\/core\/src\/search\/|^server\/crates\/http-api\/src\/routes\/search[a-z_]*\.rs$/,
    specs: /\/search|searchbox|palette/i },
  { area: 'favorites, drafts, saved for later', paths: /^client\/packages\/client\/src\/modules\/personal\/|^server\/crates\/core\/src\/(drafts|personal)\.rs$|^server\/crates\/http-api\/src\/routes\/(favorites?|drafts?|later|personal)[a-z_]*\.rs$/,
    specs: /favorite|draft|\/later|saved/i },
  { area: 'references and mentions', paths: /^client\/packages\/client\/src\/modules\/(references|comments)\/|^server\/crates\/core\/src\/(references|reference_candidates|mdbody|mdderive|legacy_markdown)\.rs$/,
    specs: /mention|backref|reference|@\$\{|' @|comment/i },
  { area: 'MCP', paths: /^server\/crates\/mcp\/|^server\/crates\/http-api\/src\/mcp_routes\.rs$/, specs: /acquireMcpGrant|\/mcp\b/ },
  { area: 'help and preview', paths: /^client\/packages\/client\/src\/(modules\/help|preview)\//, specs: /help|preview|keyboard-hints|shortcut/i },
]

// A small set every targeted product change runs as well: sign-in, the main screens and the release paths.
const COMMON = ['core-flows', 'release-flows', 'screens', 'navigation-abort']

function changedPaths(base, head) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).split('\n').filter(Boolean)
  const committed = git('diff', '--name-only', `${base}...${head}`)
  const uncommitted = head === 'HEAD' ? [...git('diff', '--name-only', 'HEAD'), ...git('ls-files', '--others', '--exclude-standard')] : []
  return [...new Set([...committed, ...uncommitted])]
}

function select(paths, specTexts) {
  const picks = new Map()
  const add = (spec, why) => picks.set(spec, [...(picks.get(spec) ?? []), why])
  const full = []
  const skipped = []
  const unknown = []
  for (const path of paths) {
    const none = NO_E2E.find(([pattern]) => pattern.test(path))
    if (none) { skipped.push(`${path}: ${none[1]}`); continue }
    const spec = /^client\/apps\/e2e\/tests\/(.+)\.spec\.ts$/.exec(path)
    if (spec) { add(spec[1], `the spec itself changed (${path})`); continue }
    const broad = BROAD.find(([pattern]) => pattern.test(path))
    if (broad) { full.push(`${path}: ${broad[1]}`); continue }
    const areas = AREAS.filter((a) => a.paths.test(path))
    if (!areas.length) { unknown.push(path); continue }
    for (const a of areas) {
      for (const [name, text] of specTexts) if (a.specs.test(text)) add(name, `${a.area} (${path})`)
    }
  }
  if (unknown.length) full.push(...unknown.map((p) => `${p}: no rule knows this path, so its effect is unknown`))
  const product = paths.some((p) => !NO_E2E.some(([pattern]) => pattern.test(p)) && !/^client\/apps\/e2e\//.test(p))
  if (!full.length && product) for (const name of COMMON) add(name, 'common risk set for every product change')
  return { full, skipped, specs: [...picks].sort(([a], [b]) => a.localeCompare(b)).map(([spec, reasons]) => ({ spec, reasons })) }
}

function main(argv) {
  let base = 'dev'
  let head = 'HEAD'
  let json = false
  const paths = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') base = argv[++i]
    else if (argv[i] === '--head') head = argv[++i]
    else if (argv[i] === '--json') json = true
    else if (argv[i].startsWith('-')) {
      console.error('usage: npm run -s select -w @penfii/e2e -- [--base <ref>] [--head <ref>] [--json] [path ...]')
      process.exit(argv[i] === '--help' || argv[i] === '-h' ? 0 : 2)
    } else paths.push(argv[i])
  }
  const changed = paths.length ? paths : changedPaths(base, head)
  const specTexts = readdirSync(testsDir).filter((f) => f.endsWith('.spec.ts'))
    .map((f) => [f.replace(/\.spec\.ts$/, ''), readFileSync(join(testsDir, f), 'utf8')])
  const result = select(changed, specTexts)
  if (json) { console.log(JSON.stringify({ base, head, changed, ...result }, null, 1)); return }
  console.log(`Changed paths: ${changed.length}${paths.length ? '' : ` (${base}...${head}${head === 'HEAD' ? ' and uncommitted' : ''})`}`)
  for (const s of result.skipped) console.log(`  no E2E: ${s}`)
  if (result.full.length) {
    console.log('FULL suite (three engines, E2E_MULTI_USER=1), because:')
    for (const f of result.full) console.log(`  ${f}`)
    console.log('  command: E2E_MULTI_USER=1 E2E_BROWSERS=chromium,firefox,webkit make e2e')
    return
  }
  if (!result.specs.length) { console.log('No E2E spec is affected.'); return }
  console.log(`Recommended specs (${result.specs.length}), three engines:`)
  for (const { spec, reasons } of result.specs) console.log(`  ${spec}: ${[...new Set(reasons)].join('; ')}`)
  console.log(`  command: E2E_BROWSERS=chromium,firefox,webkit npm run e2e -- ${result.specs.map((s) => s.spec).join(' ')}`)
  console.log('Advisory only: the release gate is the full suite; widen the run when the change reaches further than its paths say.')
}

main(process.argv.slice(2))
