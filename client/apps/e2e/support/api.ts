import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { passwordFor } from './accounts'

const HEADERS = { 'x-penfii-client': '1' }

type Json = Record<string, unknown>

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

/**
 * One request of the API as whoever `request` is signed in as, with the headers a write needs, for a test that looks at
 * the status itself (a refusal, a 204). The body is parsed JSON, and `undefined` when there is none.
 */
export async function callStatus<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<{ status: number; body: T }> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  return { status: response.status(), body: (text ? JSON.parse(text) : undefined) as T }
}

/** The same for a request that has to succeed: the body, and a failure that says what the server answered. */
export async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  expect(response.ok(), `${method} ${path} -> ${response.status()}: ${text}`).toBe(true)
  return (text ? JSON.parse(text) : undefined) as T
}

/** The API as a signed-in person, for preparing data and reading back what the screens should show. */
export class Api {
  constructor(
    readonly request: APIRequestContext,
    private readonly projectUuid: () => string = randomUUID,
  ) {}

  private async call<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const response = await this.request.fetch(path, {
      method,
      headers: { ...HEADERS, 'idempotency-key': randomUUID() },
      data: body,
    })
    const text = await response.text()
    if (!response.ok()) {
      let code = ''
      try { code = (JSON.parse(text) as { code?: string }).code ?? '' } catch { /* keep response text */ }
      throw new ApiError(response.status(), code, `${method} ${path} -> ${response.status()}: ${text}`)
    }
    return (text ? JSON.parse(text) : undefined) as T
  }

  async login(email: string): Promise<void> {
    await this.call('POST', '/v1/session/login', { email, password: passwordFor(email) })
  }

  /**
   * A person made for one test, who has never written to anyone: a member of the Workspace (or its admin or owner, by `role`), invited by this (owner) account
   * and joined through the invitation. Their password is the one `passwordFor` gives an address it does not know. Use it
   * where a test needs "somebody else" whose screens hold nothing another spec may have left (a DM from Alpha to Bravo, say).
   */
  async newPerson(workspaceId: string, label: string, role: 'MEMBER' | 'ADMIN' | 'OWNER' = 'MEMBER'): Promise<{ email: string; name: string }> {
    const tag = randomUUID().slice(0, 8)
    const person = { email: `e2e-${label}-${tag}@example.test`, name: `E2E ${label} ${tag}` }
    const { inviteToken } = await this.call<{ inviteToken: string }>('POST', `/v1/workspaces/${workspaceId}/invitations`, { email: person.email, role })
    // Accepting signs the person in; in a request context of its own, so this one stays the owner's.
    const own = await playwrightRequest.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080', ignoreHTTPSErrors: true })
    try {
      const accepted = await own.post('/v1/invitations/accept', { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { token: inviteToken, displayName: person.name, password: passwordFor(person.email) } })
      expect(accepted.ok(), await accepted.text()).toBe(true)
    } finally {
      await own.dispose()
    }
    return person
  }

  async workspaceId(): Promise<string> {
    const list = await this.call<Array<{ id: string }>>('GET', '/v1/workspaces')
    expect(list.length).toBeGreaterThan(0)
    return list[0].id
  }

  /** A Project of its own, so a test never meets another test's tickets. */
  async createProject(workspaceId: string, name: string): Promise<{ id: string }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      // UUID hex is valid under the API's 2-10 character, leading-letter contract.
      const prefix = `E${this.projectUuid().replaceAll('-', '').slice(0, 9).toUpperCase()}`
      try {
        return await this.call('POST', `/v1/workspaces/${workspaceId}/projects`, { name, teamIds: [], ticketPrefix: prefix })
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'ticket_prefix_taken' || attempt === 4) throw error
      }
    }
    throw new Error('unreachable')
  }

  async createTicket(projectId: string, title: string, descriptionMd?: string): Promise<{ id: string; key: string; revisionNo: number; statusId: string }> {
    return this.call('POST', `/v1/projects/${projectId}/tickets`, { title, descriptionMd })
  }

  async updateTicket(ticketId: string, expectedRevision: number, descriptionMd: string): Promise<{ revisionNo: number; descriptionMd: string }> {
    return this.call('PATCH', `/v1/tickets/${ticketId}`, { expectedRevision, descriptionMd })
  }

  async ticket(ticketId: string): Promise<{ revisionNo: number; descriptionMd: string }> {
    return this.call('GET', `/v1/tickets/${ticketId}`)
  }

  async board(projectId: string): Promise<{ columns: Array<{ id: string; name: string; stateId: string; tickets: Array<{ id: string; title: string; statusId: string }> }> }> {
    return this.call('GET', `/v1/projects/${projectId}/board`)
  }

  async moveTicket(ticketId: string, statusId: string, expectedRevision: number): Promise<unknown> {
    return this.call('POST', `/v1/tickets/${ticketId}/commands/move`, { statusId, expectedRevision })
  }

  /** Moves a Ticket to another Project; its key there is new and the key it had stays findable. */
  async moveTicketToProject(ticketId: string, targetProjectId: string, expectedRevision: number): Promise<{ ticket: { key: string } }> {
    return this.call('POST', `/v1/tickets/${ticketId}/commands/move-to-project`, { targetProjectId, expectedRevision })
  }

  /** `conversationId` is the channel's own id unless the server says otherwise (the client reads it the same way). */
  async createSprint(projectId: string, name: string, startsOn: string, endsOn: string): Promise<{ id: string; version: number }> {
    return this.call('POST', `/v1/projects/${projectId}/sprints`, { name, startsOn, endsOn })
  }

  async createMilestone(projectId: string, name: string): Promise<{ id: string; version: number }> {
    return this.call('POST', `/v1/projects/${projectId}/milestones`, { name })
  }

  async renameMilestone(milestoneId: string, version: number, name: string): Promise<{ version: number }> {
    return this.call('PATCH', `/v1/milestones/${milestoneId}`, { expectedVersion: version, name })
  }

  async sprintCommand(sprintId: string, command: 'start' | 'complete', version: number, extra: Record<string, unknown> = {}): Promise<{ version: number }> {
    return this.call('POST', `/v1/sprints/${sprintId}/commands/${command}`, { expectedVersion: version, ...extra })
  }

  async createChannel(workspaceId: string, name: string, visibility: 'PUBLIC' | 'PRIVATE' = 'PUBLIC'): Promise<{ id: string; name: string; conversationId: string }> {
    const channel = await this.call<{ id: string; conversationId?: string }>('POST', `/v1/workspaces/${workspaceId}/channels`, { name, visibility })
    return { id: channel.id, name, conversationId: channel.conversationId ?? channel.id }
  }

  async addChannelMember(channelId: string, userId: string): Promise<unknown> {
    return this.call('PUT', `/v1/channels/${channelId}/members/${userId}`, {})
  }

  async removeChannelMember(channelId: string, userId: string): Promise<unknown> {
    return this.call('DELETE', `/v1/channels/${channelId}/members/${userId}`)
  }

  async sendMessage(conversationId: string, bodyMd: string): Promise<unknown> {
    return this.call('POST', `/v1/conversations/${conversationId}/messages`, { bodyMd })
  }

  async messages(conversationId: string): Promise<{ items?: Array<{ bodyMd: string | null }> } & Json> {
    return this.call('GET', `/v1/conversations/${conversationId}/messages`)
  }

  async createDoc(workspaceId: string, title: string, visibility: 'WORKSPACE' | 'RESTRICTED' = 'WORKSPACE'): Promise<{ id: string; revisionNo: number }> {
    return this.call('POST', `/v1/workspaces/${workspaceId}/docs`, { title, visibility })
  }

  async doc(docId: string): Promise<{ title: string; revisionNo: number; contentMd: string }> {
    return this.call('GET', `/v1/docs/${docId}`)
  }

  async draft(contextKind: string, contextId: string): Promise<{ payload?: unknown } | null> {
    const response = await this.request.get(`/v1/drafts?contextKind=${contextKind}&contextId=${contextId}`, { headers: HEADERS })
    expect(response.status()).toBeLessThan(300)
    const text = await response.text()
    return text && text !== 'null' ? (JSON.parse(text) as { payload?: unknown }) : null
  }

  /**
   * Shows or hides one field of the Ticket field policy and returns what puts the policy back as it was found. The policy is
   * the Workspace's, and a stack has one Workspace (it is made once, at bootstrap), so it cannot belong to a test. A test that
   * needs a field shown or hidden therefore sets it first, never assuming what another spec left, and restores it in `finally`.
   */
  async setTicketFieldVisible(workspaceId: string, fieldKey: string, visible: boolean): Promise<() => Promise<void>> {
    type Groups = Array<{ key: string; fields: Array<{ key: string; visible: boolean }> }>
    const path = `/v1/workspaces/${workspaceId}/ticket-field-settings`
    const read = () => this.call<{ version: number; groups: Groups }>('GET', path)
    const write = async (groups: Groups) => {
      await this.call('PUT', path, { expectedVersion: (await read()).version, groups })
    }
    const plain = (groups: Groups) => groups.map((group) => ({ key: group.key, fields: group.fields.map(({ key, visible: shown }) => ({ key, visible: shown })) }))
    const original = plain((await read()).groups)
    if (original.some((group) => group.fields.some((field) => field.key === fieldKey && field.visible !== visible))) {
      await write(original.map((group) => ({ key: group.key, fields: group.fields.map((field) => (field.key === fieldKey ? { ...field, visible } : field)) })))
    }
    return () => write(original)
  }

  async me(): Promise<{ id: string; displayName: string }> {
    return this.call('GET', '/v1/me')
  }
}

/** A browser context that is signed in as `email` through the login screen, as a person does. */
export async function signedInContext(browser: Browser, email: string, watch: (page: Page) => void): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' })
  const page = await context.newPage()
  watch(page)
  await logIn(page, email)
  return { context, page }
}

export async function logIn(page: Page, email: string): Promise<void> {
  await page.goto('/login')
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(passwordFor(email))
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page).not.toHaveURL(/\/login/)
  // The URL changes before the landing route's lazy module is mounted. Let it settle before a caller replaces the document.
  const landing = page.locator('.product-shell, .mobile-shell')
    .or(page.getByRole('heading', { name: /No workspaces yet|Waiting for an invitation/ }))
  await expect(landing).toBeVisible()
}

/** The same sign-in through the API, for tests that only need data. */
export async function apiAs(playwrightRequest: APIRequestContext, email: string): Promise<Api> {
  const api = new Api(playwrightRequest)
  await api.login(email)
  return api
}

/** A signed-in request context of one person's own: another device of theirs, or what they do outside the screens. */
export async function deviceOf(email: string): Promise<APIRequestContext> {
  const context = await playwrightRequest.newContext({ baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080', ignoreHTTPSErrors: true })
  await call(context, 'POST', '/v1/session/login', { email, password: passwordFor(email) })
  return context
}
