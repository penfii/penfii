#!/usr/bin/env node
// Cleans up the Projects and channels that tests left behind (PFI-157), through the public API only.
//
//   list   (default)  Read-only. Prints the candidates the cleanup account can move to the trash.
//   trash  --ids ...  Moves the Projects and channels whose IDs a person confirmed to the trash.
//
// It runs as an ordinary member account named `qa-cleanup-*`: it can only act on what that account administers, and it
// never needs an owner or admin session. Nothing is deleted for good: a trashed Project or channel is restored from
// Settings > Workspace > Trash (or `restore-from-trash`).
//
// Settings come from the environment, never from arguments, so no secret reaches a shell history or a process list:
//   QA_CLEANUP_BASE_URL    origin of the Penfii server, for example http://127.0.0.1:18080
//   QA_CLEANUP_EMAIL       the cleanup account (`qa-cleanup-*@...`)
//   QA_CLEANUP_PASSWORD    its password (never printed)
//   QA_CLEANUP_WORKSPACE   the Workspace id (a test Workspace)
//   QA_CLEANUP_ALLOW_REMOTE  set to the exact origin to allow a non-loopback server (a disposable stack you may write to)
//
// Options: --match <regex> (extra name condition, case-insensitive, added to `^(qa|e2e)-`), --exclude <id,id>,
// --include-flagged (also list what has people who are not test accounts), --ids <id,id> / --ids-file <path> (trash).
//
// Exit codes: 0 done, 2 some items failed, 3 stopped on HTTP 429 (do not retry: wait for the lock to expire, about 15
// minutes after the last failure, and try once), 1 a usage or settings error.

import { readFileSync } from 'node:fs'

const TEST_NAME = /^(qa|e2e)-/i

function fail(message, code = 1) {
  console.error(message)
  process.exit(code)
}

function parseArguments(argv) {
  const options = { command: 'list', match: [], exclude: new Set(), ids: [], includeFlagged: false }
  const args = [...argv]
  if (args[0] && !args[0].startsWith('--')) options.command = args.shift()
  const value = (name) => {
    const next = args.shift()
    if (next === undefined || next.startsWith('--')) fail(`${name} needs a value`)
    return next
  }
  const list = (text) => text.split(',').map((part) => part.trim()).filter(Boolean)
  while (args.length > 0) {
    const flag = args.shift()
    if (flag === '--match') options.match.push(new RegExp(value(flag), 'i'))
    else if (flag === '--exclude') list(value(flag)).forEach((id) => options.exclude.add(id.toLowerCase()))
    else if (flag === '--ids') options.ids.push(...list(value(flag)).map((id) => id.toLowerCase()))
    else if (flag === '--ids-file') {
      const text = readFileSync(value(flag), 'utf8')
      options.ids.push(...text.split(/[\s,]+/).map((id) => id.trim().toLowerCase()).filter((id) => id && !id.startsWith('#')))
    } else if (flag === '--include-flagged') options.includeFlagged = true
    else fail(`unknown option ${flag}`)
  }
  if (!['list', 'trash'].includes(options.command)) fail('the command is list or trash')
  return options
}

function settings() {
  const read = (name) => process.env[name] ?? fail(`${name} is not set`)
  const base = new URL(read('QA_CLEANUP_BASE_URL'))
  const email = read('QA_CLEANUP_EMAIL')
  const password = read('QA_CLEANUP_PASSWORD')
  const workspace = read('QA_CLEANUP_WORKSPACE')
  if (!/^qa-cleanup-/i.test(email.split('@')[0])) fail('the cleanup account must be named qa-cleanup-*')
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
  if (!loopback && process.env.QA_CLEANUP_ALLOW_REMOTE !== base.origin) {
    fail(
      `${base.origin} is not a loopback address. Set QA_CLEANUP_ALLOW_REMOTE to exactly ${base.origin} only for a disposable stack you may write to; never for the shared QA or dev deployment.`,
    )
  }
  return { origin: base.origin, email, password, workspace }
}

class Stop extends Error {}

function client(config) {
  let cookie = ''
  const call = async (method, path, body, extra = {}) => {
    const response = await fetch(config.origin + path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-penfii-client': '1',
        ...(cookie ? { cookie } : {}),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (response.status === 429) throw new Stop('HTTP 429: stopped, nothing is retried')
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: response.status, json, headers: response.headers }
  }
  return {
    call,
    async login() {
      const answer = await call('POST', '/v1/session/login', { email: config.email, password: config.password })
      if (answer.status !== 200) throw new Stop(`sign-in failed (HTTP ${answer.status}); not retried`)
      cookie = (answer.headers.getSetCookie?.() ?? []).map((line) => line.split(';')[0]).join('; ')
      if (!cookie) throw new Stop('sign-in gave no session')
    },
  }
}

const stateOf = (item) => (item.archivedAt ? 'ARCHIVED' : 'ACTIVE')

async function readSpace(api, workspace) {
  const answer = await api.call('GET', `/v1/workspaces/${workspace}/space`)
  if (answer.status !== 200) throw new Stop(`could not read the Space (HTTP ${answer.status})`)
  return answer.json
}

function nameOk(name, options) {
  return TEST_NAME.test(name) || options.match.some((rule) => rule.test(name))
}

async function peopleFlag(api, kind, id) {
  const path = kind === 'PROJECT' ? `/v1/projects/${id}/members` : `/v1/channels/${id}/members`
  const answer = await api.call('GET', path)
  if (answer.status !== 200) return 'people-unknown'
  const people = Array.isArray(answer.json) ? answer.json : (answer.json?.members ?? [])
  const others = people.filter((person) => !TEST_NAME.test(person.displayName ?? person.name ?? ''))
  return others.length > 0 ? 'non-test-participant' : ''
}

async function candidates(api, config, options) {
  const space = await readSpace(api, config.workspace)
  const rows = []
  for (const project of space.projects) {
    rows.push({
      kind: 'PROJECT',
      id: project.id,
      name: project.name,
      created: project.createdAt,
      state: stateOf(project),
      actionable: Boolean(project.canManage),
    })
  }
  for (const channel of space.channels) {
    rows.push({
      kind: 'CHANNEL',
      id: channel.id,
      name: channel.name,
      created: null,
      state: stateOf(channel),
      actionable: channel.role === 'MANAGER',
    })
  }
  const out = []
  for (const row of rows) {
    if (!nameOk(row.name, options)) continue
    const flags = []
    if (options.exclude.has(row.id.toLowerCase())) flags.push('excluded')
    if (!row.actionable) flags.push('not-actionable-by-this-account')
    else {
      const people = await peopleFlag(api, row.kind, row.id)
      if (people) flags.push(people)
    }
    out.push({ ...row, flags })
  }
  return out
}

async function list(api, config, options) {
  const rows = await candidates(api, config, options)
  const shown = rows.filter((row) => options.includeFlagged || row.flags.length === 0)
  console.log('kind\tid\tstate\tcreated\tname\tflags')
  for (const row of shown) {
    console.log([row.kind, row.id, row.state, row.created ?? '-', JSON.stringify(row.name), row.flags.join(',') || '-'].join('\t'))
  }
  const hidden = rows.length - shown.length
  console.log(`\n${shown.length} candidate(s) listed${hidden > 0 ? `, ${hidden} flagged and left out (--include-flagged shows them)` : ''}.`)
  console.log('Nothing was changed. A person confirms the IDs, then: trash --ids <id,id> (or --ids-file <path>).')
}

async function trash(api, config, options) {
  if (options.ids.length === 0) fail('trash needs the confirmed IDs: --ids <id,id> or --ids-file <path>')
  const report = { processed: [], skipped: [], failed: [], remaining: [] }
  const pending = [...new Set(options.ids)]
  try {
    while (pending.length > 0) {
      const id = pending[0]
      // Name and state are read again right before the move: an item that was renamed or restored meanwhile is left alone.
      const space = await readSpace(api, config.workspace)
      const project = space.projects.find((item) => item.id.toLowerCase() === id)
      const channel = space.channels.find((item) => item.id.toLowerCase() === id)
      const item = project ?? channel
      const kind = project ? 'PROJECT' : 'CHANNEL'
      pending.shift()
      if (options.exclude.has(id)) {
        report.skipped.push({ id, reason: 'excluded' })
        continue
      }
      if (!item) {
        report.skipped.push({ id, reason: 'not found or already in the trash' })
        continue
      }
      if (!nameOk(item.name, options)) {
        report.skipped.push({ id, reason: `name no longer matches the test rule: ${JSON.stringify(item.name)}` })
        continue
      }
      const actionable = project ? Boolean(project.canManage) : channel.role === 'MANAGER'
      if (!actionable) {
        report.skipped.push({ id, reason: 'not actionable by this account' })
        continue
      }
      const people = await peopleFlag(api, kind, id)
      if (people === 'non-test-participant' && !options.includeFlagged) {
        report.skipped.push({ id, reason: 'has people who are not test accounts' })
        continue
      }
      const path = `/v1/${kind === 'PROJECT' ? 'projects' : 'channels'}/${id}/commands/trash`
      const answer = await api.call('POST', path, { expectedState: stateOf(item) }, { 'idempotency-key': `qa-cleanup:${id}` })
      if (answer.status === 200) report.processed.push({ id, kind, name: item.name })
      else if (answer.json?.code === 'project_already_trashed' || answer.json?.code === 'channel_already_trashed') {
        report.skipped.push({ id, reason: 'already in the trash' })
      } else if (answer.json?.code === 'state_changed') {
        report.skipped.push({ id, reason: 'its state changed meanwhile' })
      } else {
        report.failed.push({ id, status: answer.status, code: answer.json?.code ?? '-' })
      }
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    report.remaining = [...pending]
    report.stopped = error.message
  }
  console.log(`processed ${report.processed.length}, skipped ${report.skipped.length}, failed ${report.failed.length}, remaining ${report.remaining.length}`)
  for (const row of report.processed) console.log(`processed\t${row.kind}\t${row.id}\t${JSON.stringify(row.name)}`)
  for (const row of report.skipped) console.log(`skipped\t${row.id}\t${row.reason}`)
  for (const row of report.failed) console.log(`failed\t${row.id}\tHTTP ${row.status}\t${row.code}`)
  for (const id of report.remaining) console.log(`remaining\t${id}`)
  if (report.stopped) {
    console.log(`stopped: ${report.stopped}`)
    process.exit(3)
  }
  if (report.failed.length > 0) process.exit(2)
}

const options = parseArguments(process.argv.slice(2))
const config = settings()
const api = client(config)
try {
  await api.login()
  if (options.command === 'list') await list(api, config, options)
  else await trash(api, config, options)
} catch (error) {
  if (error instanceof Stop) fail(error.message, 3)
  throw error
}
