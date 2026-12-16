import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import type { Client } from '@modelcontextprotocol/client'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs } from '../support/api'
import { SdkOAuth, connectWithScopes } from '../support/mcpSdk'

// PFI-113 criterion 5: one Automation rule is created on the Web, changed over MCP, read back both ways, run once from each side,
// and its run history is read both ways. Activation is made on the Web (the standard MCP policy keeps it for the person);
// the draft, validation, the manual run and the run history are shared by both interfaces. Left behind: `e2e-auto-*` Projects,
// their rules (deactivated) and Tickets.

test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
test.describe.configure({ mode: 'serial' })

const SCOPES = ['workspace:read', 'project:read', 'project:write', 'ticket:read', 'ticket:write']
const HEADERS = { 'x-penfii-client': '1' }

type Result = { isError: boolean; data: Record<string, any> }
let mcp: { client: Client; provider: SdkOAuth }
let alphaRequest: APIRequestContext

test.beforeAll(async ({ browser, playwright }) => {
  const provider = new SdkOAuth('e2e-sdk-automation', SCOPES.join(' '))
  mcp = { client: (await connectWithScopes(browser, accountA.email, provider, SCOPES)).client, provider }
  alphaRequest = await playwright.request.newContext({ baseURL: process.env.E2E_BASE_URL })
  await apiAs(alphaRequest, accountA.email)
})
test.afterAll(async () => {
  await mcp?.client.close()
  await alphaRequest?.dispose()
})

async function tool(name: string, args: Record<string, unknown>): Promise<Result> {
  const result = await mcp.client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: Record<string, any>; content: Array<{ text?: string }> }
  const data = result.structuredContent ?? (result.content[0]?.text ? JSON.parse(result.content[0].text) as Record<string, any> : {})
  return { isError: Boolean(result.isError), data }
}
const code = (result: Result) => (result.data.error as { code?: string } | undefined)?.code

async function http(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, data?: unknown) {
  const response = await alphaRequest.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  return { status: response.status(), body: (text ? JSON.parse(text) : {}) as Record<string, any> }
}

test('a rule made on the Web is read, edited and run over MCP, and the Web and MCP show the same rule and the same run history', async () => {
  const api = await apiAs(alphaRequest, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await api.createProject(workspaceId, `e2e-auto-${tag}`)
  const ticket = await api.createTicket(project.id, `auto target ${tag}`)

  // Web creates the rule from the template; MCP reads the same rule.
  const made = await http('POST', '/v1/automation/templates/escalate_button/create', { workspaceId, projectId: project.id, name: `e2e-auto-rule-${tag}`, inputs: {} })
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300)
  const ruleId = made.body.id
  expect(ruleId, JSON.stringify(made.body).slice(0, 300)).toBeTruthy()
  try {
    const viaMcp = await tool('automation_rule_get', { ruleId })
    expect(viaMcp.isError, JSON.stringify(viaMcp.data).slice(0, 300)).toBe(false)
    const viaWeb = await http('GET', `/v1/automation/rules/${ruleId}`)
    expect(viaMcp.data.name).toBe(viaWeb.body.name)
    expect(viaMcp.data.state).toBe('DRAFT')
    expect(viaMcp.data.draft).toEqual(viaWeb.body.draft)
    const revision = viaMcp.data.draftRevision as number
    expect(revision).toBe(viaWeb.body.draftRevision)

    // MCP edits the draft; the Web reads it, the revision moved once.
    const definition = structuredClone(viaMcp.data.draft) as Record<string, any>
    definition.trigger.buttonLabel = `Escalate ${tag}`
    const edited = await tool('automation_rule_update', { ruleId, definition, expectedDraftRevision: revision, name: `e2e-auto-rule-${tag}-mcp` })
    expect(edited.isError, JSON.stringify(edited.data).slice(0, 300)).toBe(false)
    const afterEdit = await http('GET', `/v1/automation/rules/${ruleId}`)
    expect(afterEdit.body.draft.trigger.buttonLabel, 'the Web reads what MCP saved').toBe(`Escalate ${tag}`)
    expect(afterEdit.body.name).toBe(`e2e-auto-rule-${tag}-mcp`)
    const newRevision = afterEdit.body.draftRevision as number
    expect(newRevision, 'one edit, one revision').toBe(revision + 1)

    // The same stale revision is refused on both sides and changes nothing.
    const stale = await tool('automation_rule_update', { ruleId, definition, expectedDraftRevision: revision })
    expect(stale.isError).toBe(true)
    expect(code(stale)).toBe('version_conflict')
    const webStale = await http('PATCH', `/v1/automation/rules/${ruleId}`, { definition, expectedDraftRevision: revision })
    expect(webStale.status).toBe(409)
    expect((await http('GET', `/v1/automation/rules/${ruleId}`)).body.draftRevision).toBe(newRevision)

    // Web edits again, MCP sees it.
    const webDefinition = structuredClone(definition)
    webDefinition.trigger.buttonLabel = `Escalate web ${tag}`
    const webEdit = await http('PATCH', `/v1/automation/rules/${ruleId}`, { definition: webDefinition, expectedDraftRevision: newRevision })
    expect(webEdit.status, JSON.stringify(webEdit.body).slice(0, 300)).toBeLessThan(300)
    const seenByMcp = await tool('automation_rule_get', { ruleId })
    expect(seenByMcp.data.draft.trigger.buttonLabel).toBe(`Escalate web ${tag}`)

    // Validation says the same on both sides; the Web activates with the hash it shows.
    const validMcp = await tool('automation_rule_validate', { ruleId })
    const validWeb = await http('POST', `/v1/automation/rules/${ruleId}/validate`, {})
    expect(validMcp.data.valid).toBe(true)
    expect(validWeb.body.valid).toBe(true)
    expect(validMcp.data.scopeHash).toBe(validWeb.body.scopeHash)
    const activated = await http('POST', `/v1/automation/rules/${ruleId}/activate`, { confirmScopeHash: validWeb.body.scopeHash })
    expect(activated.status, JSON.stringify(activated.body).slice(0, 300)).toBeLessThan(300)
    expect((await tool('automation_rule_get', { ruleId })).data.state).toBe('ACTIVE')

    // One manual run from each side, each with its own request id; a repeated request id starts no second run.
    const webRun = await http('POST', `/v1/automation/rules/${ruleId}/run`, { requestId: randomUUID(), ticketIds: [ticket.id], inputs: { note: 'from the web' } })
    expect(webRun.status, JSON.stringify(webRun.body).slice(0, 300)).toBeLessThan(300)
    const requestId = randomUUID()
    const mcpRun = await tool('automation_rule_run', { ruleId, ticketIds: [ticket.id], inputs: { note: 'from mcp' }, requestId })
    expect(mcpRun.isError, JSON.stringify(mcpRun.data).slice(0, 300)).toBe(false)
    const mcpAgain = await tool('automation_rule_run', { ruleId, ticketIds: [ticket.id], inputs: { note: 'from mcp' }, requestId })
    expect(mcpAgain.data.runIds, 'a repeated request id starts no second run').toEqual(mcpRun.data.runIds)
    const runIds = [...(webRun.body.runIds as string[]), ...(mcpRun.data.runIds as string[])]
    expect(runIds).toHaveLength(2)

    // The runs finish (the worker is on the stack); both interfaces list the same runs and show the same state and steps.
    await expect.poll(async () => {
      const states = await Promise.all(runIds.map(async (id) => (await http('GET', `/v1/automation/runs/${id}`)).body.run?.state as string))
      return states.every((state) => state && !['QUEUED', 'RUNNING'].includes(state)) ? states.join(',') : 'waiting'
    }, { message: 'both runs reach a final state', timeout: 60_000 }).not.toBe('waiting')
    const webRuns = (await http('GET', `/v1/automation/rules/${ruleId}/runs?limit=10`)).body.runs as Array<{ id: string; state: string }>
    const mcpRuns = (await tool('automation_rule_runs', { ruleId })).data.runs as Array<{ id: string; state: string }>
    expect(mcpRuns.map((run) => `${run.id}:${run.state}`).sort()).toEqual(webRuns.map((run) => `${run.id}:${run.state}`).sort())
    expect(mcpRuns.map((run) => run.id).sort()).toEqual([...runIds].sort())
    for (const id of runIds) {
      const web = (await http('GET', `/v1/automation/runs/${id}`)).body
      const viaMcpRun = await tool('automation_run_get', { runId: id })
      expect(viaMcpRun.isError, JSON.stringify(viaMcpRun.data).slice(0, 300)).toBe(false)
      expect(viaMcpRun.data.run.state).toBe(web.run.state)
      expect((viaMcpRun.data.steps ?? []).map((step: { stepNo: number; actionKind: string; state: string; errorCode: string | null }) => [step.stepNo, step.actionKind, step.state, step.errorCode]))
        .toEqual((web.steps ?? []).map((step: { stepNo: number; actionKind: string; state: string; errorCode: string | null }) => [step.stepNo, step.actionKind, step.state, step.errorCode]))
    }
    // The rule's effect is one thing, read through both: the Ticket is Urgent and carries both notes as comments.
    const finalTicket = await tool('ticket_get', { ticketId: ticket.id })
    expect(JSON.stringify(finalTicket.data)).toContain('URGENT')
    const comments = (await tool('ticket_comments_list', { ticketId: ticket.id })).data.comments as Array<{ body: string }>
    expect(comments.map((comment) => comment.body).sort().join('|')).toContain('from the web')
    expect(comments.map((comment) => comment.body).join('|')).toContain('from mcp')
  } finally {
    await http('POST', `/v1/automation/rules/${ruleId}/deactivate`, {})
  }
})
