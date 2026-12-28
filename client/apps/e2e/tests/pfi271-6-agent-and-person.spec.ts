import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { mcpCall } from '../support/mcp'
import { acquireMcpGrant, type McpGrant } from '../support/mcpGrant'

// PFI-271 scenario 6, the web side: a person edits a Ticket description while their own agent writes it through MCP.
// The order is the order of the steps: the agent writes while the person's editor is open, and the person saves after.

let grant: McpGrant | null = null
test.beforeAll(async ({ browser }) => {
  grant = await acquireMcpGrant(browser, accountA.email, { revokeGiven: true })
  test.skip(!grant, 'needs E2E_MCP_TOKEN (consented by the first account) or the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
})
test.afterAll(async () => {
  await grant?.revoke()
})

async function agent(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const { isError, structured } = await mcpCall(grant!.token, 'qa-pfi271', name, args)
  if (isError) throw new Error(`MCP ${name}: ${JSON.stringify(structured)}`)
  return structured
}

async function agentAppends(ticketId: string, line: string) {
  const read = await agent('ticket_get', { ticketId })
  await agent('ticket_update', { ticketId, expectedRevision: read.revisionNo, description: { format: 'markdown', value: `${String(read.description)}\n\n${line}` } })
}

test('the person who saves after their agent keeps both texts, and sees the next agent write without a reload', async ({ page, request, allowProblem }) => {
  // The refusal this test provokes: the server's 409 for a save over a newer revision, and the browser's note of it.
  allowProblem(/^409 PATCH \S+\/v1\/tickets\//)
  allowProblem(/status of 409/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `e2e agent and person ${randomUUID().slice(0, 5)}`)
  const ticket = await owner.createTicket(project.id, 'Written by two', 'First part.\n\nMiddle part.\n\nLast part.')

  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const panel = page.getByRole('complementary', { name: 'Ticket detail' })
  await panel.getByRole('button', { name: 'Edit description' }).click()
  const editor = panel.getByRole('textbox', { name: 'Description' })
  await editor.fill('First part, by the person.\n\nMiddle part.\n\nLast part.')

  await agentAppends(ticket.id, 'Added by the agent.')

  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(panel.getByRole('alert').filter({ hasText: 'Someone saved first' })).toBeVisible()
  await expect(editor).toHaveValue(/First part, by the person\./)
  await panel.getByRole('button', { name: 'Re-apply on the latest' }).click()
  await expect(editor).toHaveValue(/^First part, by the person\.\n\nMiddle part\.\n\nLast part\.\n\nAdded by the agent\.\s*$/)
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editor).toHaveCount(0)
  const saved = (await owner.ticket(ticket.id)).descriptionMd
  expect(saved).toContain('First part, by the person.')
  expect(saved).toContain('Added by the agent.')

  await agentAppends(ticket.id, 'A later note of the agent.')
  await expect(panel.getByText('A later note of the agent.')).toBeVisible()
})
