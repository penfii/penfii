#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { chromium } from '@playwright/test'

function option(name, fallback) {
  const index = process.argv.indexOf(name)
  return index < 0 ? fallback : process.argv[index + 1]
}

const baseURL = process.env.E2E_BASE_URL
const remote = process.env.E2E_REMOTE_ORIGIN
if (!baseURL) throw new Error('Set E2E_BASE_URL to a disposable E2E stack')
const origin = new URL(baseURL)
if (remote ? origin.origin !== remote || origin.protocol !== 'https:' : !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) {
  throw new Error('Use a loopback E2E_BASE_URL or repeat its HTTPS origin in E2E_REMOTE_ORIGIN')
}
const counts = Object.fromEntries(['projects', 'channels', 'tickets'].map((name) => [name, Number(option(`--${name}`, 0))]))
if (Object.values(counts).some((count) => !Number.isInteger(count) || count < 0) || counts.projects > 100 || counts.channels > 1000 || counts.tickets > 5000) {
  throw new Error('Counts must be non-negative integers within caps: 100 projects, 1000 channels, 5000 tickets')
}
const browser = await chromium.launch(process.env.E2E_TLS_SPKI ? { args: [`--ignore-certificate-errors-spki-list=${process.env.E2E_TLS_SPKI}`] } : undefined)
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: Boolean(process.env.E2E_TLS_IGNORE_ERRORS) })
  const request = context.request
  const email = process.env.E2E_EMAIL_A ?? 'e2e-a@example.test'
  const password = process.env.E2E_PASSWORD_A ?? process.env.E2E_PASSWORD ?? 'E2E-Pass-2026-local-only'
  const login = await request.post(`${baseURL}/v1/session/login`, { headers: { 'x-penfii-client': '1' }, data: { email, password } })
  if (!login.ok()) throw new Error(`Login failed with HTTP ${login.status()}`)
  const workspacesResponse = await request.get(`${baseURL}/v1/workspaces`, { headers: { 'x-penfii-client': '1' } })
  if (!workspacesResponse.ok()) throw new Error(`Workspace lookup failed with HTTP ${workspacesResponse.status()}`)
  const workspaces = await workspacesResponse.json()
  const workspaceId = option('--workspace', '')
  if (!workspaceId || !workspaces.some((workspace) => workspace.id === workspaceId)) throw new Error('The selected workspace is not accessible to the E2E account')
  if (counts.tickets > 0 && counts.projects === 0) throw new Error('Ticket generation requires at least one generated project')

  async function post(path, data) {
    const response = await request.post(`${baseURL}${path}`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
    if (!response.ok()) throw new Error(`POST ${path} failed with HTTP ${response.status()}`)
    return response.json()
  }

  const tag = randomUUID().replaceAll('-', '').slice(0, 12)
  const projects = []
  for (let i = 0; i < counts.projects; i++) {
    projects.push(await post(`/v1/workspaces/${workspaceId}/projects`, { name: `e2e-large-${tag}-project-${i}`, teamIds: [], ticketPrefix: `L${tag.slice(0, 8).toUpperCase()}${i.toString(36).toUpperCase()}`.slice(0, 10) }))
  }
  for (let i = 0; i < counts.channels; i++) {
    await post(`/v1/workspaces/${workspaceId}/channels`, { name: `e2e-large-${tag}-channel-${i}`, visibility: 'PUBLIC' })
  }
  for (let i = 0; i < counts.tickets; i++) {
    const project = projects[i % projects.length]
    if (!project) throw new Error('Ticket generation requires at least one generated project')
    await post(`/v1/projects/${project.id}/tickets`, { title: `e2e-large-${tag}-ticket-${i}` })
  }
  console.log(JSON.stringify({ tag, workspaceId, ...counts }))
  await context.close()
} finally {
  await browser.close()
}
