import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from '@playwright/test/reporter'
import { skipEntry, type SkipEntry } from './skips'

/**
 * The record of one run, in the run's folder (`E2E_ARTIFACTS_DIR`, set by run.sh for local and external runs):
 * `run.json` (source commit and tree, engines and their versions, command, stack profile, non-secret settings, totals,
 * every skip with its registered meaning, every failure with its trace and screenshots) and the same as text in
 * `summary.txt`. The skip summary is also printed at the end of every run, with or without a folder.
 *
 * A skip whose reason is not in support/skips.ts (or that has none) fails the run: an unexplained skip is a hidden gap.
 */

// Settings that say what was run. Passwords, tokens and account overrides are never recorded.
const RECORDED_ENV = ['E2E_BROWSERS', 'E2E_RUNNER', 'E2E_STACK_PROFILE', 'E2E_MULTI_USER', 'E2E_MU_ENGINES', 'E2E_BASE_URL',
  'E2E_REMOTE_ORIGIN', 'E2E_MCP_OAUTH', 'E2E_MAILPIT', 'CI'] as const

type Outcome = { project: string; title: string; location: string; status: TestResult['status']; retry: number }
type Failure = Outcome & { error: string; evidence: string[] }
type Skip = Outcome & { reason: string | undefined }

const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')

function readKeyValues(file: string): Record<string, string> {
  if (!existsSync(file)) return {}
  return Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter((line) => line.includes('='))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
}

export default class RunRecord implements Reporter {
  private readonly folder = process.env.E2E_ARTIFACTS_DIR
  private readonly startedAt = new Date()
  private config: FullConfig | undefined
  private readonly outcomes: Outcome[] = []
  private readonly failures: Failure[] = []
  private readonly skips: Skip[] = []

  printsToStdio() {
    return false
  }

  onBegin(config: FullConfig, _suite: Suite) {
    this.config = config
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const outcome: Outcome = {
      project: test.parent.project()?.name ?? '',
      title: test.titlePath().slice(3).join(' › '),
      location: `${relative(this.config?.rootDir ?? '', test.location.file)}:${test.location.line}`,
      status: result.status,
      retry: result.retry,
    }
    this.outcomes.push(outcome)
    if (result.status === 'skipped') {
      const annotations = [...result.annotations, ...test.annotations].filter((a) => a.type === 'skip' || a.type === 'fixme')
      this.skips.push({ ...outcome, reason: annotations.find((a) => a.description)?.description })
    } else if (result.status !== 'passed') {
      const evidence = result.attachments.filter((a) => a.path).map((a) => (this.folder ? relative(this.folder, a.path!) : a.path!))
      const error = (result.error?.message ?? result.errors[0]?.message ?? '').replace(ansi, '').split('\n').slice(0, 3).join(' | ')
      this.failures.push({ ...outcome, error, evidence })
    }
  }

  async onEnd(result: FullResult) {
    const finishedAt = new Date()
    const totals: Record<string, Record<string, number>> = {}
    for (const { project, status } of this.outcomes) {
      totals[project] ??= {}
      totals[project][status] = (totals[project][status] ?? 0) + 1
    }
    // A test that did not run because the run stopped (a failure with --max-failures, an interrupt) has no reason of its own.
    const notRun = result.status === 'passed' ? '(no reason given)' : '(no reason given, or not run: the run stopped)'
    const groups = new Map<string, { entry: SkipEntry | undefined; count: number; projects: Record<string, number>; tests: string[] }>()
    for (const skip of this.skips) {
      const reason = skip.reason ?? notRun
      const group = groups.get(reason) ?? { entry: skipEntry(skip.reason), count: 0, projects: {}, tests: [] }
      group.count += 1
      group.projects[skip.project] = (group.projects[skip.project] ?? 0) + 1
      group.tests.push(`[${skip.project}] ${skip.location} ${skip.title}`)
      groups.set(reason, group)
    }
    const unexplained = [...groups.entries()].filter(([, g]) => !g.entry).map(([reason]) => reason)
    const status: FullResult['status'] = unexplained.length && result.status === 'passed' ? 'failed' : result.status

    const lines: string[] = []
    const count = (projects: Record<string, number>) => Object.entries(projects).map(([p, n]) => `${p} ${n}`).join(', ')
    lines.push(`E2E run: ${status} (Playwright ${this.config?.version ?? '?'}, ${((finishedAt.getTime() - this.startedAt.getTime()) / 60000).toFixed(1)} min)`)
    for (const [project, byStatus] of Object.entries(totals)) {
      lines.push(`  ${project}: ${Object.entries(byStatus).map(([s, n]) => `${n} ${s}`).join(', ')}`)
    }
    lines.push(`Skipped: ${this.skips.length}${this.skips.length ? ', by condition:' : ''}`)
    for (const [reason, g] of groups) {
      lines.push(`  ${g.count} × ${g.entry ? g.entry.kind : 'UNEXPLAINED'}: ${reason} [${count(g.projects)}]`)
      if (g.entry) lines.push(`      covered by: ${g.entry.coveredBy}; gap: ${g.entry.gap}${g.entry.ticket ? ` (${g.entry.ticket})` : ''}`)
      else for (const t of g.tests) lines.push(`      ${t}`)
    }
    if (unexplained.length) {
      lines.push('FAIL: skips whose reason is not registered in apps/e2e/support/skips.ts (add it with what covers it and the gap):')
      for (const reason of unexplained) lines.push(`  ${reason}`)
    }
    if (this.failures.length) {
      lines.push(`Failed: ${this.failures.length}`)
      for (const f of this.failures) {
        lines.push(`  [${f.project}] ${f.location} ${f.title} (${f.status}): ${f.error}`)
        for (const path of f.evidence) lines.push(`      ${path}`)
      }
    }
    const text = lines.join('\n')
    console.log(`\n${text}\n`)

    if (!this.folder) return { status }
    mkdirSync(this.folder, { recursive: true })
    const enginesFolder = join(this.folder, 'engines')
    const engines = existsSync(enginesFolder)
      ? readdirSync(enginesFolder).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(enginesFolder, f), 'utf8')) as unknown)
      : []
    const record = {
      status,
      playwrightStatus: result.status,
      startedAt: this.startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      source: readKeyValues(join(this.folder, 'source.txt')),
      playwright: this.config?.version,
      projects: this.config?.projects.map((p) => p.name),
      engines,
      workers: this.config?.workers,
      shard: this.config?.shard,
      arguments: process.argv.slice(2),
      settings: Object.fromEntries(RECORDED_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
      totals,
      skips: [...groups].map(([reason, g]) => ({ reason, count: g.count, registered: g.entry ?? null, projects: g.projects, tests: g.tests })),
      unexplainedSkips: unexplained,
      failures: this.failures,
    }
    writeFileSync(join(this.folder, 'run.json'), `${JSON.stringify(record, null, 1)}\n`)
    writeFileSync(join(this.folder, 'summary.txt'), `${text}\n`)
    return { status }
  }
}
